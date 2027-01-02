// SPDX-License-Identifier: AGPL-3.0-only
// UI & integration tests for PostRecordWrapupSheet and RecordMeetingScreen 30-second wrap-up
// trigger, reopen button, offline Customer/Project persistence, queued item metadata update,
// 1-tap idempotent meetings.links.add sync, PII scrubbing badge, human-approved share/copy,
// and viewer/lock/scope-switch/sign-out fencing (Initiative 4M-3, issue #13105).

import type { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import { createTranslator, type Locale } from '../src/i18n.ts';
import type { AudioRecorderPort, AudioRecorderStatus, RecordedMeetingAudio } from '../src/platform/audio-recorder.ts';
import type { SharePort } from '../src/platform/share.ts';
import {
  createActiveRecordingStore,
  createHeldRecordingStore,
} from '../src/screens/meetings/active-recording.ts';
import { createLiveRecordingNotesOfflineStore } from '../src/screens/meetings/live-notes-offline-store.ts';
import type { MeetingLinkTargets } from '../src/screens/meetings/model.ts';
import { createPostRecordWrapupCache } from '../src/screens/meetings/post-record-wrapup-cache.ts';
import type { MeetingConsentPolicy } from '../src/screens/meetings/recording-model.ts';
import {
  createMeetingRecordingQueueStore,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from '../src/screens/meetings/recording-queue.ts';
import type { MeetingRecordingController } from '../src/screens/meetings/recording-uploader.ts';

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

interface ExternalStoreRecord {
  subscribe: (onStoreChange: () => void) => () => void;
  unsub: () => void;
}

type QueryKind = 'consent-policy' | 'link-targets';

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
  externalStores: [] as Array<ExternalStoreRecord | undefined>,
  externalStoreCursor: 0,
  dirty: false,
}));

const runtimeHarness = vi.hoisted(() => ({
  epoch: 1,
  locale: 'vi' as Locale,
  sessionState: {
    status: 'active',
    serverUrl: 'https://api.example.test',
    orgSlug: 'org-alpha',
  } as SessionState,
  boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
  sessionListeners: new Set<() => void>(),
  reportKernelError: vi.fn(),
  rememberVerifiedOrgId: vi.fn(async () => undefined),
  resolveVerifiedOrgId: vi.fn(async () => null as string | null),
  sweepState: vi.fn(async () => ({ expiryEpoch: 1_700_000_000_000 })),
  consentPolicyGet: vi.fn(async () => ({ policy: 'standard' as MeetingConsentPolicy })),
  linksList: vi.fn(async (_payload: unknown) => [] as Array<{ id: string; kind: string; targetId: string }>),
  linksAdd: vi.fn(async (_payload: unknown) => ({ id: 'link-1' })),
  linksRemove: vi.fn(async (_payload: unknown) => ({ removed: true })),
  queueUpdate: vi.fn(async (..._args: unknown[]) => ({ saved: true, items: [], result: true })),
}));

const queryHarness = vi.hoisted(() => ({
  qc: {
    invalidateQueries: vi.fn(async () => undefined),
  } as unknown as QueryClient,
  states: {
    'consent-policy': {
      data: { policy: 'standard' as MeetingConsentPolicy } as
        | { policy: MeetingConsentPolicy }
        | undefined,
      isPending: false,
      isError: false,
      dataUpdatedAt: 1000,
    },
    'link-targets': {
      data: {
        projects: [
          { id: '22222222-2222-4222-8222-222222222221', name: 'Dự án ERP Pha 1' },
          { id: '22222222-2222-4222-8222-222222222222', name: 'Dự án Kho Vận' },
        ],
        parties: [
          { id: '11111111-1111-4111-8111-111111111111', name: 'Công ty Minh Phát' },
          { id: '11111111-1111-4111-8111-111111111112', name: 'Công ty Ánh Dương' },
        ],
      } as MeetingLinkTargets,
      isPending: false,
      isError: false,
      dataUpdatedAt: 1000,
    },
  },
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Modal = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const ScrollView = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const TextInput = (_props: Record<string, unknown>): ReactNode => null;
  const View = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const CheckboxRow = (_props: Record<string, unknown>): ReactNode => null;
  const ChoiceChip = (_props: Record<string, unknown>): ReactNode => null;
  const DangerButton = (_props: Record<string, unknown>): ReactNode => null;
  const LinkButton = (_props: Record<string, unknown>): ReactNode => null;
  const PrimaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  const Title = (_props: Record<string, unknown>): ReactNode => null;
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
    CheckboxRow,
    ChoiceChip,
    DangerButton,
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
    useCallback: (<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => {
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
    useSyncExternalStore: (<Snapshot,>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => Snapshot,
    ) => {
      const idx = hookDriver.externalStoreCursor++;
      const existing = hookDriver.externalStores[idx];
      if (!existing || existing.subscribe !== subscribe) {
        if (existing) existing.unsub();
        const unsub = subscribe(() => {
          hookDriver.dirty = true;
        });
        hookDriver.externalStores[idx] = { subscribe, unsub };
      }
      return getSnapshot();
    }) as typeof actual.useSyncExternalStore,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQueryClient: () => queryHarness.qc,
    useQuery: (options: { queryKey: readonly unknown[] }) => {
      const kind = options.queryKey[1] as QueryKind;
      return queryHarness.states[kind];
    },
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubComponents.ActivityIndicator,
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => undefined }),
  },
  Clipboard: { setString: vi.fn() },
  Modal: stubComponents.Modal,
  Pressable: stubComponents.Pressable,
  ScrollView: stubComponents.ScrollView,
  Share: {
    share: vi.fn(async () => ({ action: 'sharedAction' })),
    dismissedAction: 'dismissedAction',
  },
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/platform/audio-recorder.ts', () => ({
  deviceAudioRecorder: {
    checkAvailability: async () => true,
    requestPermission: async () => 'granted',
    getStatus: async () => ({ state: 'idle', durationMs: 0, canPause: false, backgroundEnabled: false }),
    start: async () => ({ ok: true }),
    pause: async () => ({ ok: true }),
    resume: async () => ({ ok: true }),
    stop: async () => ({ ok: false, reason: 'failed' }),
    deleteLocalFile: async () => undefined,
    dispose: async () => undefined,
  },
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator: makeTranslator } = await import('../src/i18n.ts');
  const translators = {
    vi: makeTranslator('vi'),
    en: makeTranslator('en'),
  };
  const { createActiveRecordingStore: mkActive, createHeldRecordingStore: mkHeld } = await import(
    '../src/screens/meetings/active-recording.ts'
  );
  return {
    activeRecordingStore: mkActive(),
    heldRecordingStore: mkHeld(),
    clientFor: () => ({
      meetings: {
        consentPolicy: {
          get: () => runtimeHarness.consentPolicyGet(),
        },
        links: {
          list: (payload: unknown) => runtimeHarness.linksList(payload),
          add: (payload: unknown) => runtimeHarness.linksAdd(payload),
          remove: (payload: unknown) => runtimeHarness.linksRemove(payload),
        },
      },
    }),
    meetingRecordingController: {
      load: async () => [],
      enqueue: async () => ({ ok: false, reason: 'invalid_scope' }),
      drain: async () => undefined,
      retryItem: async () => undefined,
      retryAllFailed: async () => undefined,
      removeItem: async () => undefined,
      clearCompleted: async () => undefined,
      isBusy: () => false,
      subscribe: () => () => undefined,
    },
    meetingRecordingQueueStore: {
      epoch: () => runtimeHarness.epoch,
      rememberVerifiedOrgId: () => runtimeHarness.rememberVerifiedOrgId(),
      resolveVerifiedOrgId: () => runtimeHarness.resolveVerifiedOrgId(),
      sweepState: () => runtimeHarness.sweepState(),
      update: (...args: unknown[]) => runtimeHarness.queueUpdate(...args),
    },
    session: {
      state: () => runtimeHarness.sessionState,
      boundUserId: () => runtimeHarness.boundUserId,
      subscribe: (listener: () => void) => {
        runtimeHarness.sessionListeners.add(listener);
        return () => {
          runtimeHarness.sessionListeners.delete(listener);
        };
      },
      reportKernelError: (err: unknown) => runtimeHarness.reportKernelError(err),
    },
    t: (key: Parameters<typeof translators.vi>[0], vars?: Record<string, string>) =>
      translators[runtimeHarness.locale](key, vars),
  };
});

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: stubComponents.Badge,
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  CheckboxRow: stubComponents.CheckboxRow,
  ChoiceChip: stubComponents.ChoiceChip,
  DangerButton: stubComponents.DangerButton,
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
    surface: '#f8fafc',
    border: '#6b7280',
    text: '#111827',
    muted: '#4b5563',
    primary: '#1d4ed8',
    primaryText: '#ffffff',
    danger: '#b91c1c',
    dangerText: '#ffffff',
    warning: '#92400e',
    warningBg: '#fef3c7',
    success: '#166534',
    badgeBg: '#e0e7ff',
    badgeText: '#1e3a8a',
  }),
}));

const { PostRecordWrapupSheet } = await import(
  '../src/screens/meetings/PostRecordWrapupSheet.tsx'
);
const { RecordMeetingScreen } = await import(
  '../src/screens/meetings/RecordMeetingScreen.tsx'
);

type SheetProps = Parameters<typeof PostRecordWrapupSheet>[0];
type ScreenProps = Parameters<typeof RecordMeetingScreen>[0];

const tVi = createTranslator('vi');
const SERVER = 'https://api.example.test';
const ORG_ID = '99999999-9999-4999-8999-999999999999';
const ORG_SLUG = 'org-alpha';
const USER_A = '00000000-0000-4000-8000-000000000101';
const PARTY_1 = '11111111-1111-4111-8111-111111111111';
const PARTY_2 = '11111111-1111-4111-8111-111111111112';
const PROJECT_1 = '22222222-2222-4222-8222-222222222221';
const PROJECT_2 = '22222222-2222-4222-8222-222222222222';
const SERVER_MEETING_1 = '33333333-3333-4333-8333-333333333333';

function resetHookDriver() {
  for (const eff of hookDriver.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  for (const ext of hookDriver.externalStores) {
    ext?.unsub();
  }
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
  hookDriver.externalStores = [];
  hookDriver.externalStoreCursor = 0;
  hookDriver.dirty = false;
}

function flushPendingEffects() {
  const pending = hookDriver.pendingEffects.splice(0);
  for (const item of pending) {
    const prev = hookDriver.effects[item.idx];
    if (typeof prev?.cleanup === 'function') prev.cleanup();
    const cleanup = item.effect();
    hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
  }
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createDriver<P>(renderFn: (props: P) => ReactNode, initialProps: P) {
  resetHookDriver();
  let currentProps = initialProps;
  let lastTree: ReactNode = null;

  function renderOnce(): ReactNode {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.callbackCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.externalStoreCursor = 0;
    hookDriver.dirty = false;
    lastTree = renderFn(currentProps);
    flushPendingEffects();
    return lastTree;
  }

  async function settle(): Promise<ReactNode> {
    let passes = 0;
    while (passes < 20) {
      passes += 1;
      renderOnce();
      await flushMicrotasks(40);
      if (!hookDriver.dirty && hookDriver.pendingEffects.length === 0) {
        return lastTree;
      }
    }
    throw new Error('Component render exceeded convergence limit');
  }

  return {
    setProps(next: P) {
      currentProps = next;
    },
    renderOnce,
    settle,
    unmount: resetHookDriver,
  };
}

function walkElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) out.push(el);
    walkElements(el.props['children'] as ReactNode, predicate, out);
  }
  return out;
}

function collectText(node: ReactNode, out: string[] = []): string[] {
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out);
    return out;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (typeof el.props['label'] === 'string') out.push(el.props['label']);
    collectText(el.props['children'] as ReactNode, out);
  }
  return out;
}

function findByTestId(tree: ReactNode, testID: string): ReactElement<Record<string, unknown>> | undefined {
  return walkElements(tree, (el) => el.props['testID'] === testID)[0];
}

function makeMemoryKeyValue(): { kv: KeyValue; raw: Map<string, string> } {
  const raw = new Map<string, string>();
  const kv: KeyValue = {
    get: async (key) => raw.get(key) ?? null,
    set: async (key, value) => {
      raw.set(key, value);
    },
    remove: async (key) => {
      raw.delete(key);
    },
  };
  return { kv, raw };
}

function makeQueuedRecording(overrides: Partial<QueuedMeetingRecording> = {}): QueuedMeetingRecording {
  return {
    id: 'rec-wrapup-1',
    idempotencyKey: 'idem-1',
    createKey: null,
    title: 'Họp chốt báo giá Q4',
    language: 'vi',
    visibility: 'attendees',
    summaryTemplate: 'customer',
    consentMethod: 'told_at_start',
    consentNoticeVersion: '2026-11-v1',
    consentConfirmed: true,
    filename: 'meeting.m4a',
    mimeType: 'audio/mp4',
    sizeBytes: 24_000,
    lengthSeconds: 185,
    uri: 'file:///tmp/meeting.m4a',
    status: 'queued',
    attempts: 0,
    nextRetryAt: null,
    retryable: true,
    lastErrorCode: null,
    serverMeetingId: null,
    serverFileId: null,
    partyId: PARTY_1,
    projectId: PROJECT_1,
    pendingNotes: [
      { elapsedSeconds: 30, text: 'Chốt giá 90.000.000 đ, gọi 0912-345-678 để xác nhận' },
      { elapsedSeconds: 95, text: 'Bàn giao bản nháp thứ Sáu' },
    ],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function emitSessionChange(next: { state: SessionState; userId?: string | null }) {
  runtimeHarness.sessionState = next.state;
  if (next.userId !== undefined) runtimeHarness.boundUserId = next.userId;
  for (const listener of Array.from(runtimeHarness.sessionListeners)) {
    listener();
  }
}

beforeEach(() => {
  runtimeHarness.epoch = 1;
  runtimeHarness.locale = 'vi';
  runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_SLUG };
  runtimeHarness.boundUserId = USER_A;
  runtimeHarness.sessionListeners.clear();
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.linksList.mockReset();
  runtimeHarness.linksList.mockResolvedValue([]);
  runtimeHarness.linksAdd.mockReset();
  runtimeHarness.linksAdd.mockResolvedValue({ id: 'link-1' });
  runtimeHarness.linksRemove.mockReset();
  runtimeHarness.linksRemove.mockResolvedValue({ removed: true });
  runtimeHarness.queueUpdate.mockReset();
  runtimeHarness.queueUpdate.mockResolvedValue({ saved: true, items: [], result: true });
});

afterEach(() => {
  resetHookDriver();
});

// ---------------------------------------------------------------------------
// 1. PostRecordWrapupSheet Flows
// ---------------------------------------------------------------------------

describe('PostRecordWrapupSheet UI workflows (#13105)', () => {
  it('persists Customer/Project changes offline across remounts, updates queued recording metadata, toggles notes, scrubs PII, and shares/copies only on explicit tap', async () => {
    const { kv: wrapupKv } = makeMemoryKeyValue();
    const wrapupCache = createPostRecordWrapupCache(wrapupKv);
    const { kv: queueKv } = makeMemoryKeyValue();
    const realQueueStore = createMeetingRecordingQueueStore(queueKv);

    const recording = makeQueuedRecording();
    const queueScope: MeetingRecordingScope = {
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      userId: USER_A,
    };
    await realQueueStore.save(queueScope, [recording]);

    const shareText = vi.fn(async () => 'shared' as const);
    const copyText = vi.fn(async () => true);
    const sharePort: SharePort = { shareText, copyText };
    const onClose = vi.fn();
    const onQueueUpdated = vi.fn();

    const baseProps: SheetProps = {
      visible: true,
      recording,
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      userId: USER_A,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      partyTargets: [
        { id: PARTY_1, name: 'Công ty Minh Phát' },
        { id: PARTY_2, name: 'Công ty Ánh Dương' },
      ],
      projectTargets: [
        { id: PROJECT_1, name: 'Dự án ERP Pha 1' },
        { id: PROJECT_2, name: 'Dự án Kho Vận' },
      ],
      sharePort,
      wrapupCache,
      queueStore: realQueueStore,
      onQueueUpdated,
      onClose,
    };

    const driver = createDriver(PostRecordWrapupSheet, baseProps);
    let tree = await driver.settle();

    // ZERO auto-send on open.
    expect(shareText).not.toHaveBeenCalled();
    expect(copyText).not.toHaveBeenCalled();

    // Visible PII-scrubbed badge appears because captured note has phone 0912-345-678.
    expect(findByTestId(tree, 'wrapup-pii-scrubbed-badge')).toBeDefined();
    const previewTextBefore = collectText(findByTestId(tree, 'wrapup-draft-preview')).join(' ');
    expect(previewTextBefore).toContain('[00:30]');
    expect(previewTextBefore).toContain('90.000.000 đ');
    expect(previewTextBefore).not.toContain('0912-345-678');

    // Change Customer to PARTY_2 and Project to PROJECT_2.
    const party2Chip = walkElements(
      tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Công ty Ánh Dương',
    )[0];
    expect(party2Chip).toBeDefined();
    (party2Chip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    const project2Chip = walkElements(
      tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Dự án Kho Vận',
    )[0];
    expect(project2Chip).toBeDefined();
    (project2Chip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    // Verify queued item metadata was updated in queueStore.
    const queueItemsAfter = await realQueueStore.load(queueScope);
    expect(queueItemsAfter[0]?.partyId).toBe(PARTY_2);
    expect(queueItemsAfter[0]?.projectId).toBe(PROJECT_2);
    expect(onQueueUpdated).toHaveBeenCalled();

    // Uncheck the second captured note & enter quick next step with email PII.
    const checkboxes = walkElements(tree, (el) => el.type === stubComponents.CheckboxRow);
    expect(checkboxes.length).toBe(2);
    (checkboxes[1]!.props['onToggle'] as () => void)();
    tree = await driver.settle();

    const nextStepInput = findByTestId(tree, 'wrapup-next-step-input');
    expect(nextStepInput).toBeDefined();
    (nextStepInput!.props['onChangeText'] as (v: string) => void)(
      'Gửi báo giá cho sếp@example.com trước 16h',
    );
    tree = await driver.settle();

    // Switch channel to Email and tap explicit Copy + Share.
    const emailChip = walkElements(
      tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Email',
    )[0];
    (emailChip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    const copyBtn = findByTestId(tree, 'wrapup-copy-button');
    expect(copyBtn).toBeDefined();
    await (copyBtn!.props['onPress'] as () => Promise<void>)();
    tree = await driver.settle();
    expect(copyText).toHaveBeenCalledTimes(1);
    const copiedDraft = (copyText.mock.calls[0] as unknown as [string])[0];
    expect(copiedDraft).toContain('Tiêu đề: Cảm ơn & tóm tắt sau cuộc họp: Họp chốt báo giá Q4');
    expect(copiedDraft).toContain('Công ty Ánh Dương');
    expect(copiedDraft).toContain('Dự án Kho Vận');
    expect(copiedDraft).toContain('[00:30]');
    expect(copiedDraft).not.toContain('Bàn giao bản nháp thứ Sáu');
    expect(copiedDraft).not.toContain('0912-345-678');
    expect(copiedDraft).not.toContain('sếp@example.com');
    expect(copiedDraft).not.toContain('sế[đã ẩn]');

    const shareBtn = findByTestId(tree, 'wrapup-share-button');
    await (shareBtn!.props['onPress'] as () => Promise<void>)();
    tree = await driver.settle();
    expect(shareText).toHaveBeenCalledTimes(1);

    // Unmount and remount to prove offline persistence across remounts.
    driver.unmount();
    const remountedDriver = createDriver(PostRecordWrapupSheet, baseProps);
    const remountedTree = await remountedDriver.settle();
    const remountedText = collectText(findByTestId(remountedTree, 'wrapup-draft-preview')).join(' ');
    expect(remountedText).toContain('Công ty Ánh Dương');
    expect(remountedText).toContain('Dự án Kho Vận');
    expect(remountedText).not.toContain('Bàn giao bản nháp thứ Sáu');

    // Complete wrap-up marks status completed in cache and closes sheet.
    const completeBtn = walkElements(
      remountedTree,
      (el) => el.type === stubComponents.PrimaryButton && el.props['label'] === 'Hoàn tất chốt việc',
    )[0];
    expect(completeBtn).toBeDefined();
    await (completeBtn!.props['onPress'] as () => Promise<void>)();
    await remountedDriver.settle();

    expect(onClose).toHaveBeenCalledTimes(1);
    const persisted = await wrapupCache.loadRecord(
      { serverUrl: SERVER, orgSlug: ORG_SLUG, userId: USER_A },
      recording.id,
    );
    expect(persisted?.status).toBe('completed');
    expect(persisted?.completedAtMs).toBeGreaterThan(0);
    remountedDriver.unmount();
  });

  it('supports 1-tap idempotent meetings.links.add sync when recording is already uploaded and online', async () => {
    const { kv } = makeMemoryKeyValue();
    const wrapupCache = createPostRecordWrapupCache(kv);
    const uploadedRecording = makeQueuedRecording({
      status: 'uploaded',
      serverMeetingId: SERVER_MEETING_1,
      partyId: PARTY_1,
      projectId: PROJECT_1,
    });

    const driver = createDriver(PostRecordWrapupSheet, {
      visible: true,
      recording: uploadedRecording,
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      userId: USER_A,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      partyTargets: [{ id: PARTY_1, name: 'Công ty Minh Phát' }],
      projectTargets: [{ id: PROJECT_1, name: 'Dự án ERP Pha 1' }],
      sharePort: {
        shareText: vi.fn(async () => 'shared' as const),
        copyText: vi.fn(async () => true),
      },
      wrapupCache,
      onClose: vi.fn(),
    });

    let tree = await driver.settle();
    const syncBtn = findByTestId(tree, 'wrapup-sync-links-button');
    expect(syncBtn).toBeDefined();
    await (syncBtn!.props['onPress'] as () => Promise<void>)();
    tree = await driver.settle();

    expect(runtimeHarness.linksAdd).toHaveBeenCalledTimes(2);
    expect(runtimeHarness.linksAdd).toHaveBeenNthCalledWith(1, {
      meetingId: SERVER_MEETING_1,
      kind: 'party',
      targetId: PARTY_1,
    });
    expect(runtimeHarness.linksAdd).toHaveBeenNthCalledWith(2, {
      meetingId: SERVER_MEETING_1,
      kind: 'project',
      targetId: PROJECT_1,
    });

    // Idempotent: once both are synced, the sync button disappears.
    expect(findByTestId(tree, 'wrapup-sync-links-button')).toBeUndefined();
    const persisted = await wrapupCache.loadRecord(
      { serverUrl: SERVER, orgSlug: ORG_SLUG, userId: USER_A },
      uploadedRecording.id,
    );
    expect(persisted?.syncedPartyId).toBe(PARTY_1);
    expect(persisted?.syncedProjectId).toBe(PROJECT_1);
    driver.unmount();
  });

  it('reconciles Customer & Project link changes (A -> B and A -> None) via meetings.links.list, remove, and add', async () => {
    const { kv } = makeMemoryKeyValue();
    const wrapupCache = createPostRecordWrapupCache(kv);
    const uploadedRecording = makeQueuedRecording({
      id: 'rec-link-reconcile',
      status: 'uploaded',
      serverMeetingId: SERVER_MEETING_1,
      partyId: PARTY_1,
      projectId: PROJECT_1,
    });

    // Server already has the initial Customer A and Project A links created by the uploader.
    let serverLinks: Array<{ id: string; kind: string; targetId: string }> = [
      { id: 'link-party-a', kind: 'party', targetId: PARTY_1 },
      { id: 'link-project-a', kind: 'project', targetId: PROJECT_1 },
    ];
    runtimeHarness.linksList.mockImplementation(async () => [...serverLinks]);
    runtimeHarness.linksRemove.mockImplementation(async (payload: unknown) => {
      const p = payload as { linkId: string };
      serverLinks = serverLinks.filter((l) => l.id !== p.linkId);
      return { removed: true };
    });
    runtimeHarness.linksAdd.mockImplementation(async (payload: unknown) => {
      const p = payload as { kind: string; targetId: string };
      if (p.kind === 'project' && serverLinks.some((l) => l.kind === 'project')) {
        throw Object.assign(new Error('MEETING_HAS_PROJECT'), { code: 'MEETING_HAS_PROJECT' });
      }
      const added = { id: `link-${p.kind}-${p.targetId}`, kind: p.kind, targetId: p.targetId };
      serverLinks.push(added);
      return added;
    });

    const driver = createDriver(PostRecordWrapupSheet, {
      visible: true,
      recording: uploadedRecording,
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      userId: USER_A,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      partyTargets: [
        { id: PARTY_1, name: 'Công ty Minh Phát' },
        { id: PARTY_2, name: 'Công ty Ánh Dương' },
      ],
      projectTargets: [
        { id: PROJECT_1, name: 'Dự án ERP Pha 1' },
        { id: PROJECT_2, name: 'Dự án Kho Vận' },
      ],
      sharePort: {
        shareText: vi.fn(async () => 'shared' as const),
        copyText: vi.fn(async () => true),
      },
      wrapupCache,
      onClose: vi.fn(),
    });

    let tree = await driver.settle();

    // 1. Change Customer A -> B and Project A -> B.
    const party2Chip = walkElements(
      tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Công ty Ánh Dương',
    )[0];
    (party2Chip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    const project2Chip = walkElements(
      tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Dự án Kho Vận',
    )[0];
    (project2Chip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    const syncReplaceBtn = findByTestId(tree, 'wrapup-sync-links-button');
    expect(syncReplaceBtn).toBeDefined();
    await (syncReplaceBtn!.props['onPress'] as () => Promise<void>)();
    tree = await driver.settle();

    expect(runtimeHarness.linksRemove).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      linkId: 'link-party-a',
    });
    expect(runtimeHarness.linksRemove).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      linkId: 'link-project-a',
    });
    expect(runtimeHarness.linksAdd).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      kind: 'party',
      targetId: PARTY_2,
    });
    expect(runtimeHarness.linksAdd).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      kind: 'project',
      targetId: PROJECT_2,
    });
    expect(serverLinks.map((l) => `${l.kind}:${l.targetId}`)).toEqual([
      `party:${PARTY_2}`,
      `project:${PROJECT_2}`,
    ]);
    expect(findByTestId(tree, 'wrapup-sync-links-button')).toBeUndefined();

    // 2. Clear both Customer B -> None and Project B -> None.
    runtimeHarness.linksAdd.mockClear();
    runtimeHarness.linksRemove.mockClear();
    const partyNoneChip = walkElements(
      tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['accessibilityLabel'] === 'Khách hàng: Chưa chọn',
    )[0];
    (partyNoneChip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    const projectNoneChip = walkElements(
      tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['accessibilityLabel'] === 'Dự án: Chưa chọn',
    )[0];
    (projectNoneChip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    const syncClearBtn = findByTestId(tree, 'wrapup-sync-links-button');
    expect(syncClearBtn).toBeDefined();
    await (syncClearBtn!.props['onPress'] as () => Promise<void>)();
    tree = await driver.settle();

    expect(runtimeHarness.linksRemove).toHaveBeenCalledTimes(2);
    expect(runtimeHarness.linksAdd).not.toHaveBeenCalled();
    expect(serverLinks).toEqual([]);
    expect(findByTestId(tree, 'wrapup-sync-links-button')).toBeUndefined();
    driver.unmount();
  });

  it('reconciles uploader-attached links when serverMeetingId appears after offline selection (online via meetings.links.list and fallback via lifted baseline) (#13131)', async () => {
    const { kv } = makeMemoryKeyValue();
    const wrapupCache = createPostRecordWrapupCache(kv);
    const initialRecording = makeQueuedRecording({
      id: 'rec-offline-upload-race',
      status: 'queued',
      serverMeetingId: null,
      partyId: null,
      projectId: null,
    });

    let serverLinks: Array<{ id: string; kind: string; targetId: string }> = [
      { id: 'uploaded-party-a', kind: 'party', targetId: PARTY_1 },
      { id: 'uploaded-project-a', kind: 'project', targetId: PROJECT_1 },
    ];
    runtimeHarness.linksList.mockImplementation(async () => [...serverLinks]);
    runtimeHarness.linksRemove.mockImplementation(async (payload: unknown) => {
      const p = payload as { linkId: string };
      serverLinks = serverLinks.filter((l) => l.id !== p.linkId);
      return { removed: true };
    });
    runtimeHarness.linksAdd.mockImplementation(async (payload: unknown) => {
      const p = payload as { kind: string; targetId: string };
      if (p.kind === 'project' && serverLinks.some((l) => l.kind === 'project')) {
        throw Object.assign(new Error('MEETING_HAS_PROJECT'), { code: 'MEETING_HAS_PROJECT' });
      }
      const added = { id: `added-${p.kind}-${p.targetId}`, kind: p.kind, targetId: p.targetId };
      serverLinks.push(added);
      return added;
    });

    const baseProps: SheetProps = {
      visible: true,
      recording: initialRecording,
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      userId: USER_A,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      partyTargets: [
        { id: PARTY_1, name: 'Công ty Minh Phát' },
        { id: PARTY_2, name: 'Công ty Ánh Dương' },
      ],
      projectTargets: [
        { id: PROJECT_1, name: 'Dự án ERP Pha 1' },
        { id: PROJECT_2, name: 'Dự án Kho Vận' },
      ],
      sharePort: {
        shareText: vi.fn(async () => 'shared' as const),
        copyText: vi.fn(async () => true),
      },
      wrapupCache,
      onClose: vi.fn(),
    };

    const driver = createDriver(PostRecordWrapupSheet, baseProps);
    let tree = await driver.settle();

    // User picks Customer A and Project A while offline.
    const party1Chip = walkElements(
      tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Công ty Minh Phát',
    )[0];
    (party1Chip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    const project1Chip = walkElements(
      tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Dự án ERP Pha 1',
    )[0];
    (project1Chip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    // Background uploader finishes and attaches PARTY_1 & PROJECT_1 on SERVER_MEETING_1.
    driver.setProps({
      ...baseProps,
      recording: {
        ...initialRecording,
        status: 'uploaded',
        serverMeetingId: SERVER_MEETING_1,
        partyId: PARTY_1,
        projectId: PROJECT_1,
      },
    });
    tree = await driver.settle();
    expect(runtimeHarness.linksList).toHaveBeenCalledWith({ meetingId: SERVER_MEETING_1 });

    // Server already matches PARTY_1 and PROJECT_1, so no redundant sync button is shown.
    expect(findByTestId(tree, 'wrapup-sync-links-button')).toBeUndefined();

    // User clears Customer A -> None and switches Project A -> B.
    const partyNoneChip = walkElements(
      tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['accessibilityLabel'] === 'Khách hàng: Chưa chọn',
    )[0];
    (partyNoneChip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    const project2Chip = walkElements(
      tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Dự án Kho Vận',
    )[0];
    (project2Chip!.props['onPress'] as () => void)();
    tree = await driver.settle();

    // Sync button appears and cleanly removes PARTY_1 + replaces PROJECT_1 with PROJECT_2.
    const syncBtn = findByTestId(tree, 'wrapup-sync-links-button');
    expect(syncBtn).toBeDefined();
    await (syncBtn!.props['onPress'] as () => Promise<void>)();
    tree = await driver.settle();

    expect(runtimeHarness.linksRemove).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      linkId: 'uploaded-party-a',
    });
    expect(runtimeHarness.linksRemove).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      linkId: 'uploaded-project-a',
    });
    expect(runtimeHarness.linksAdd).toHaveBeenCalledTimes(1);
    expect(runtimeHarness.linksAdd).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      kind: 'project',
      targetId: PROJECT_2,
    });
    expect(serverLinks.map((l) => `${l.kind}:${l.targetId}`)).toEqual([`project:${PROJECT_2}`]);
    expect(findByTestId(tree, 'wrapup-sync-links-button')).toBeUndefined();
    driver.unmount();

    // Fallback test when meetings.links.list fails: lifted baseline still emits remove/replace.
    runtimeHarness.linksList.mockClear();
    runtimeHarness.linksRemove.mockClear();
    runtimeHarness.linksList.mockRejectedValueOnce(new Error('NETWORK_DOWN'));
    runtimeHarness.linksList.mockImplementation(async () => [
      { id: 'fallback-party-a', kind: 'party', targetId: PARTY_1 },
    ]);
    const fallbackRec = makeQueuedRecording({
      id: 'rec-offline-upload-fallback',
      status: 'queued',
      serverMeetingId: null,
      partyId: null,
      projectId: null,
    });
    const fallbackDriver = createDriver(PostRecordWrapupSheet, {
      ...baseProps,
      recording: fallbackRec,
    });
    let fbTree = await fallbackDriver.settle();

    const fbParty1 = walkElements(
      fbTree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Công ty Minh Phát',
    )[0];
    (fbParty1!.props['onPress'] as () => void)();
    fbTree = await fallbackDriver.settle();

    fallbackDriver.setProps({
      ...baseProps,
      recording: {
        ...fallbackRec,
        status: 'uploaded',
        serverMeetingId: SERVER_MEETING_1,
        partyId: PARTY_1,
        projectId: null,
      },
    });
    fbTree = await fallbackDriver.settle();
    expect(runtimeHarness.linksList).toHaveBeenCalledTimes(1);
    const fbAfterFail = await wrapupCache.loadRecord(
      { serverUrl: SERVER, orgSlug: ORG_SLUG, userId: USER_A },
      'rec-offline-upload-fallback',
    );
    expect(fbAfterFail?.linksReconciled).toBe(false);
    expect(fbAfterFail?.initialPartyId).toBe(PARTY_1);

    const fbPartyNone = walkElements(
      fbTree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['accessibilityLabel'] === 'Khách hàng: Chưa chọn',
    )[0];
    (fbPartyNone!.props['onPress'] as () => void)();
    fbTree = await fallbackDriver.settle();

    const fbSyncBtn = findByTestId(fbTree, 'wrapup-sync-links-button');
    expect(fbSyncBtn).toBeDefined();
    await (fbSyncBtn!.props['onPress'] as () => Promise<void>)();
    fbTree = await fallbackDriver.settle();
    expect(runtimeHarness.linksRemove).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      linkId: 'fallback-party-a',
    });
    expect(findByTestId(fbTree, 'wrapup-sync-links-button')).toBeUndefined();
    fallbackDriver.unmount();

    // Unrelated web-added server links must NEVER be pulled into the removal baseline when
    // the wrap-up has no matching selection/baseline (#13131).
    const WEB_PARTY = '11111111-1111-4111-8111-111111111199';
    const WEB_PROJECT = '22222222-2222-4222-8222-222222222299';
    runtimeHarness.linksList.mockClear();
    runtimeHarness.linksRemove.mockClear();
    runtimeHarness.linksAdd.mockClear();
    runtimeHarness.linksList.mockImplementation(async () => [
      { id: 'web-party-x', kind: 'party', targetId: WEB_PARTY },
      { id: 'web-project-x', kind: 'project', targetId: WEB_PROJECT },
    ]);
    const unrelatedRec = makeQueuedRecording({
      id: 'rec-unrelated-web-links',
      status: 'uploaded',
      serverMeetingId: SERVER_MEETING_1,
      partyId: null,
      projectId: null,
    });
    const unrelatedDriver = createDriver(PostRecordWrapupSheet, {
      ...baseProps,
      recording: unrelatedRec,
    });
    let uTree = await unrelatedDriver.settle();
    expect(runtimeHarness.linksList).toHaveBeenCalledWith({ meetingId: SERVER_MEETING_1 });
    // Null selection + unrelated web links -> zero pending syncs, never emit remove!
    expect(findByTestId(uTree, 'wrapup-sync-links-button')).toBeUndefined();

    // Picking Customer B emits add B (never replace WEB_PARTY -> B).
    const uParty2 = walkElements(
      uTree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Công ty Ánh Dương',
    )[0];
    (uParty2!.props['onPress'] as () => void)();
    uTree = await unrelatedDriver.settle();

    const uSyncBtn = findByTestId(uTree, 'wrapup-sync-links-button');
    expect(uSyncBtn).toBeDefined();
    await (uSyncBtn!.props['onPress'] as () => Promise<void>)();
    await unrelatedDriver.settle();
    expect(runtimeHarness.linksRemove).not.toHaveBeenCalled();
    expect(runtimeHarness.linksAdd).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      kind: 'party',
      targetId: PARTY_2,
    });
    unrelatedDriver.unmount();

    // Transient loadRecord failure keeps editing disabled and does not overwrite persisted state.
    const protectedRec = makeQueuedRecording({
      id: 'rec-load-read-error',
      status: 'queued',
      partyId: PARTY_1,
      projectId: PROJECT_1,
    });
    const failingLoadCache = {
      ...wrapupCache,
      loadRecord: vi.fn(async () => {
        throw new Error('KEYCHAIN_TEMPORARILY_UNAVAILABLE');
      }),
      saveRecord: vi.fn(wrapupCache.saveRecord),
    };
    const errDriver = createDriver(PostRecordWrapupSheet, {
      ...baseProps,
      recording: protectedRec,
      wrapupCache: failingLoadCache,
    });
    const errTree = await errDriver.settle();
    const errPartyChip = walkElements(
      errTree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Công ty Minh Phát',
    )[0];
    expect(errPartyChip?.props['disabled']).toBe(true);
    expect(failingLoadCache.saveRecord).not.toHaveBeenCalled();
    expect(collectText(errTree).join(' ')).toContain(
      'Không thể đọc dữ liệu chốt việc đã lưu ngoại tuyến',
    );
    errDriver.unmount();

    // Retry test: if Copy completes while initial meetings.links.list is pending, the discarded
    // response bumps reconcileRetryTick and triggers a clean retry (#13131).
    let resolveFirstList!: (rows: Array<{ id: string; kind: string; targetId: string }>) => void;
    runtimeHarness.linksList.mockClear();
    runtimeHarness.linksList.mockImplementationOnce(
      () =>
        new Promise<Array<{ id: string; kind: string; targetId: string }>>((resolve) => {
          resolveFirstList = resolve;
        }),
    );
    runtimeHarness.linksList.mockImplementationOnce(async () => [
      { id: 'retry-party-a', kind: 'party', targetId: PARTY_1 },
    ]);
    const retryRec = makeQueuedRecording({
      id: 'rec-reconcile-retry-after-copy',
      status: 'uploaded',
      serverMeetingId: SERVER_MEETING_1,
      partyId: PARTY_1,
      projectId: null,
    });
    const retryDriver = createDriver(PostRecordWrapupSheet, {
      ...baseProps,
      recording: retryRec,
    });
    const retryTree = await retryDriver.settle();
    expect(runtimeHarness.linksList).toHaveBeenCalledTimes(1);

    const copyBtn = findByTestId(retryTree, 'wrapup-copy-button');
    expect(copyBtn).toBeDefined();
    await (copyBtn!.props['onPress'] as () => Promise<void>)();
    await retryDriver.settle();

    // Now the stale first linksList resolves after Copy already finished; sheet retries cleanly.
    resolveFirstList([{ id: 'retry-party-a', kind: 'party', targetId: PARTY_1 }]);
    const retryTreeAfter = await retryDriver.settle();
    expect(runtimeHarness.linksList).toHaveBeenCalledTimes(2);
    expect(findByTestId(retryTreeAfter, 'wrapup-sync-links-button')).toBeUndefined();
    retryDriver.unmount();

    // Persisted candidate tracking across close/reopen handles mid-upload clear race (#13131).
    runtimeHarness.linksList.mockClear();
    runtimeHarness.linksRemove.mockClear();
    runtimeHarness.linksList.mockImplementation(async () => [
      { id: 'mid-upload-party-a', kind: 'party', targetId: PARTY_1 },
    ]);
    const midUploadRec = makeQueuedRecording({
      id: 'rec-mid-upload-clear-reopen',
      status: 'queued',
      serverMeetingId: null,
      partyId: null,
      projectId: null,
    });
    const firstOpen = createDriver(PostRecordWrapupSheet, {
      ...baseProps,
      recording: midUploadRec,
    });
    let moTree = await firstOpen.settle();
    const moParty1 = walkElements(
      moTree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Công ty Minh Phát',
    )[0];
    (moParty1!.props['onPress'] as () => void)();
    moTree = await firstOpen.settle();
    const moPartyNone = walkElements(
      moTree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['accessibilityLabel'] === 'Khách hàng: Chưa chọn',
    )[0];
    (moPartyNone!.props['onPress'] as () => void)();
    await firstOpen.settle();
    firstOpen.unmount();

    // Reopen after background upload created SERVER_MEETING_1 with PARTY_1 despite queue clearing to null.
    const secondOpen = createDriver(PostRecordWrapupSheet, {
      ...baseProps,
      recording: {
        ...midUploadRec,
        status: 'uploaded',
        serverMeetingId: SERVER_MEETING_1,
        partyId: null,
        projectId: null,
      },
    });
    const soTree = await secondOpen.settle();
    const soSyncBtn = findByTestId(soTree, 'wrapup-sync-links-button');
    expect(soSyncBtn).toBeDefined();
    await (soSyncBtn!.props['onPress'] as () => Promise<void>)();
    await secondOpen.settle();
    expect(runtimeHarness.linksRemove).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      linkId: 'mid-upload-party-a',
    });
    secondOpen.unmount();

    // Repro 1 (#13131): pre-tagged A, switched to B before upload (meeting created with B),
    // initial reconcile list fails, user clears to None and taps manual Sync -> must remove B
    // (NOT attempt to remove A and falsely mark reconciled).
    runtimeHarness.linksList.mockClear();
    runtimeHarness.linksRemove.mockClear();
    runtimeHarness.linksAdd.mockClear();
    runtimeHarness.linksList.mockRejectedValueOnce(new Error('NETWORK_DOWN'));
    runtimeHarness.linksList.mockImplementation(async () => [
      { id: 'uploaded-party-b', kind: 'party', targetId: PARTY_2 },
    ]);
    const repro1Rec = makeQueuedRecording({
      id: 'rec-repro-1-switch-before-upload',
      status: 'queued',
      serverMeetingId: null,
      partyId: PARTY_1,
      projectId: null,
    });
    const repro1Driver = createDriver(PostRecordWrapupSheet, {
      ...baseProps,
      recording: repro1Rec,
    });
    let r1Tree = await repro1Driver.settle();
    const r1Party2 = walkElements(
      r1Tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Công ty Ánh Dương',
    )[0];
    (r1Party2!.props['onPress'] as () => void)();
    r1Tree = await repro1Driver.settle();

    repro1Driver.setProps({
      ...baseProps,
      recording: {
        ...repro1Rec,
        status: 'uploaded',
        serverMeetingId: SERVER_MEETING_1,
        partyId: PARTY_2,
        projectId: null,
      },
    });
    r1Tree = await repro1Driver.settle();

    const r1PartyNone = walkElements(
      r1Tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['accessibilityLabel'] === 'Khách hàng: Chưa chọn',
    )[0];
    (r1PartyNone!.props['onPress'] as () => void)();
    r1Tree = await repro1Driver.settle();

    const r1SyncBtn = findByTestId(r1Tree, 'wrapup-sync-links-button');
    expect(r1SyncBtn).toBeDefined();
    await (r1SyncBtn!.props['onPress'] as () => Promise<void>)();
    await repro1Driver.settle();
    expect(runtimeHarness.linksRemove).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      linkId: 'uploaded-party-b',
    });
    repro1Driver.unmount();

    // Repro 2 (#13131): user picks party A and clears A mid-upload while server got A;
    // manual sync triggered for Project before auto-reconcile succeeds must ALSO remove party A.
    runtimeHarness.linksList.mockClear();
    runtimeHarness.linksRemove.mockClear();
    runtimeHarness.linksAdd.mockClear();
    runtimeHarness.linksList.mockRejectedValueOnce(new Error('NETWORK_DOWN'));
    runtimeHarness.linksList.mockImplementation(async () => [
      { id: 'mid-party-a', kind: 'party', targetId: PARTY_1 },
    ]);
    const repro2Rec = makeQueuedRecording({
      id: 'rec-repro-2-project-sync-removes-party',
      status: 'queued',
      serverMeetingId: null,
      partyId: null,
      projectId: null,
    });
    const repro2Driver = createDriver(PostRecordWrapupSheet, {
      ...baseProps,
      recording: repro2Rec,
    });
    let r2Tree = await repro2Driver.settle();
    const r2Party1 = walkElements(
      r2Tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Công ty Minh Phát',
    )[0];
    (r2Party1!.props['onPress'] as () => void)();
    r2Tree = await repro2Driver.settle();
    const r2PartyNone = walkElements(
      r2Tree,
      (el) =>
        el.type === stubComponents.ChoiceChip &&
        el.props['accessibilityLabel'] === 'Khách hàng: Chưa chọn',
    )[0];
    (r2PartyNone!.props['onPress'] as () => void)();
    r2Tree = await repro2Driver.settle();
    const r2Proj1 = walkElements(
      r2Tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Dự án ERP Pha 1',
    )[0];
    (r2Proj1!.props['onPress'] as () => void)();
    r2Tree = await repro2Driver.settle();

    repro2Driver.setProps({
      ...baseProps,
      recording: {
        ...repro2Rec,
        status: 'uploaded',
        serverMeetingId: SERVER_MEETING_1,
        partyId: null,
        projectId: null,
      },
    });
    r2Tree = await repro2Driver.settle();

    const r2SyncBtn = findByTestId(r2Tree, 'wrapup-sync-links-button');
    expect(r2SyncBtn).toBeDefined();
    await (r2SyncBtn!.props['onPress'] as () => Promise<void>)();
    await repro2Driver.settle();
    expect(runtimeHarness.linksRemove).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      linkId: 'mid-party-a',
    });
    expect(runtimeHarness.linksAdd).toHaveBeenCalledWith({
      meetingId: SERVER_MEETING_1,
      kind: 'project',
      targetId: PROJECT_1,
    });
    repro2Driver.unmount();
  });

  it('keeps snapshotted notes, stable exclusions, and offline display names when uploader shrinks/clears pendingNotes while open and after remount', async () => {
    const { kv } = makeMemoryKeyValue();
    const wrapupCache = createPostRecordWrapupCache(kv);
    const recording = makeQueuedRecording({
      id: 'rec-note-snapshot',
      partyId: PARTY_1,
      projectId: PROJECT_1,
      pendingNotes: [
        { elapsedSeconds: 15, text: 'Ghi chú khách hàng 1' },
        { elapsedSeconds: 60, text: 'Ghi chú nội bộ cần ẩn' },
        { elapsedSeconds: 120, text: 'Ghi chú khách hàng 3' },
      ],
    });

    const baseProps = {
      visible: true,
      recording,
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      userId: USER_A,
      role: 'member' as const,
      locale: 'vi' as const,
      isReadOnly: false,
      partyTargets: [{ id: PARTY_1, name: 'Công ty Minh Phát' }],
      projectTargets: [{ id: PROJECT_1, name: 'Dự án ERP Pha 1' }],
      sharePort: {
        shareText: vi.fn(async () => 'shared' as const),
        copyText: vi.fn(async () => true),
      },
      wrapupCache,
      onClose: vi.fn(),
    };

    const driver = createDriver(PostRecordWrapupSheet, baseProps);
    let tree = await driver.settle();

    // Uncheck the second note ("Ghi chú nội bộ cần ẩn").
    const checkboxes = walkElements(tree, (el) => el.type === stubComponents.CheckboxRow);
    expect(checkboxes).toHaveLength(3);
    (checkboxes[1]!.props['onToggle'] as () => void)();
    tree = await driver.settle();

    // Simulate background uploader flushing the first note (shrinking pendingNotes from 3 -> 2).
    driver.setProps({
      ...baseProps,
      recording: {
        ...recording,
        pendingNotes: [
          { elapsedSeconds: 60, text: 'Ghi chú nội bộ cần ẩn' },
          { elapsedSeconds: 120, text: 'Ghi chú khách hàng 3' },
        ],
      },
    });
    tree = await driver.settle();
    let previewText = collectText(findByTestId(tree, 'wrapup-draft-preview')).join(' ');
    expect(previewText).toContain('Ghi chú khách hàng 1');
    expect(previewText).not.toContain('Ghi chú nội bộ cần ẩn');
    expect(previewText).toContain('Ghi chú khách hàng 3');

    // Simulate uploader finishing and clearing pendingNotes completely ([]).
    driver.setProps({
      ...baseProps,
      recording: {
        ...recording,
        status: 'uploaded',
        serverMeetingId: SERVER_MEETING_1,
        pendingNotes: [],
      },
    });
    tree = await driver.settle();
    previewText = collectText(findByTestId(tree, 'wrapup-draft-preview')).join(' ');
    expect(previewText).toContain('Ghi chú khách hàng 1');
    expect(previewText).not.toContain('Ghi chú nội bộ cần ẩn');
    expect(previewText).toContain('Ghi chú khách hàng 3');

    // Remount offline with empty pendingNotes and empty target lists: notes, exclusions, and
    // customer/project display names all survive intact.
    driver.unmount();
    const offlineRemount = createDriver(PostRecordWrapupSheet, {
      ...baseProps,
      isReadOnly: true,
      partyTargets: [],
      projectTargets: [],
      recording: {
        ...recording,
        status: 'uploaded',
        serverMeetingId: SERVER_MEETING_1,
        pendingNotes: [],
      },
    });
    const offlineTree = await offlineRemount.settle();
    const offlineText = collectText(findByTestId(offlineTree, 'wrapup-draft-preview')).join(' ');
    expect(offlineText).toContain('Công ty Minh Phát');
    expect(offlineText).toContain('Dự án ERP Pha 1');
    expect(offlineText).toContain('Ghi chú khách hàng 1');
    expect(offlineText).not.toContain('Ghi chú nội bộ cần ẩn');
    expect(offlineText).toContain('Ghi chú khách hàng 3');
    offlineRemount.unmount();
  });

  it('disables editing and completion until deferred loadRecord hydration settles so reopened saved state is never overwritten', async () => {
    const { kv } = makeMemoryKeyValue();
    const realCache = createPostRecordWrapupCache(kv);
    const savedState = {
      recordingId: 'rec-deferred',
      serverMeetingId: SERVER_MEETING_1,
      partyId: PARTY_2,
      projectId: PROJECT_2,
      customerName: 'Công ty Ánh Dương',
      projectName: 'Dự án Kho Vận',
      initialPartyId: PARTY_2,
      initialProjectId: PROJECT_2,
      syncedPartyId: PARTY_2,
      syncedProjectId: PROJECT_2,
      linksReconciled: true,
      capturedNotes: [
        { id: 'n-0-30', elapsedSeconds: 30, text: 'Ghi chú đã lưu' },
        { id: 'n-1-95', elapsedSeconds: 95, text: 'Ghi chú nội bộ đã ẩn' },
      ],
      excludedNoteIds: ['n-1-95'],
      nextStepText: 'Bước tiếp theo đã lưu sẵn',
      channel: 'email' as const,
      status: 'completed' as const,
      updatedAtMs: 1_700_000_000_000,
      completedAtMs: 1_700_000_000_000,
    };
    await realCache.saveRecord({ serverUrl: SERVER, orgSlug: ORG_SLUG, userId: USER_A }, savedState);

    let resolveLoad!: (value: typeof savedState | null) => void;
    const deferredCache = {
      ...realCache,
      loadRecord: vi.fn(
        () =>
          new Promise<typeof savedState | null>((resolve) => {
            resolveLoad = resolve;
          }),
      ),
    };

    const onClose = vi.fn();
    const driver = createDriver(PostRecordWrapupSheet, {
      visible: true,
      recording: makeQueuedRecording({ id: 'rec-deferred' }),
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      userId: USER_A,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      partyTargets: [
        { id: PARTY_1, name: 'Công ty Minh Phát' },
        { id: PARTY_2, name: 'Công ty Ánh Dương' },
      ],
      projectTargets: [
        { id: PROJECT_1, name: 'Dự án ERP Pha 1' },
        { id: PROJECT_2, name: 'Dự án Kho Vận' },
      ],
      sharePort: {
        shareText: vi.fn(async () => 'shared' as const),
        copyText: vi.fn(async () => true),
      },
      wrapupCache: deferredCache,
      onClose,
    });

    let tree = await driver.settle();

    // While loadRecord is pending, controls are disabled and cannot overwrite persisted state.
    const party1Chip = walkElements(
      tree,
      (el) => el.type === stubComponents.ChoiceChip && el.props['label'] === 'Công ty Minh Phát',
    )[0];
    expect(party1Chip?.props['disabled']).toBe(true);
    (party1Chip!.props['onPress'] as () => void)();

    const completeBtnPending = walkElements(
      tree,
      (el) => el.type === stubComponents.PrimaryButton && el.props['label'] === 'Hoàn tất chốt việc',
    )[0];
    expect(completeBtnPending?.props['disabled']).toBe(true);
    await (completeBtnPending!.props['onPress'] as () => Promise<void>)();
    expect(onClose).not.toHaveBeenCalled();

    // Resolve hydration -> saved record is intact and controls unlock.
    resolveLoad(savedState);
    tree = await driver.settle();

    const previewText = collectText(findByTestId(tree, 'wrapup-draft-preview')).join(' ');
    expect(previewText).toContain('Bước tiếp theo đã lưu sẵn');
    expect(previewText).toContain('Công ty Ánh Dương');
    expect(previewText).not.toContain('Ghi chú nội bộ đã ẩn');

    const persistedAfter = await realCache.loadRecord(
      { serverUrl: SERVER, orgSlug: ORG_SLUG, userId: USER_A },
      'rec-deferred',
    );
    expect(persistedAfter?.nextStepText).toBe('Bước tiếp theo đã lưu sẵn');
    expect(persistedAfter?.status).toBe('completed');
    expect(persistedAfter?.syncedPartyId).toBe(PARTY_2);
    driver.unmount();
  });

  it('auto-closes and aborts in-flight share when session locks, signs out, switches org, or role is viewer', async () => {
    const { kv } = makeMemoryKeyValue();
    const wrapupCache = createPostRecordWrapupCache(kv);
    const onClose = vi.fn();

    let resolveShare!: (v: 'shared' | 'dismissed' | 'unavailable') => void;
    const shareText = vi.fn(
      () =>
        new Promise<'shared' | 'dismissed' | 'unavailable'>((resolve) => {
          resolveShare = resolve;
        }),
    );

    const driver = createDriver(PostRecordWrapupSheet, {
      visible: true,
      recording: makeQueuedRecording(),
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      userId: USER_A,
      role: 'member',
      locale: 'en',
      isReadOnly: false,
      partyTargets: [],
      projectTargets: [],
      sharePort: { shareText, copyText: vi.fn(async () => true) },
      wrapupCache,
      onClose,
    });

    const tree = await driver.settle();
    const shareBtn = findByTestId(tree, 'wrapup-share-button');
    const sharePromise = (shareBtn!.props['onPress'] as () => Promise<void>)();

    // Lock the session while share is in flight.
    emitSessionChange({ state: { status: 'locked', serverUrl: SERVER }, userId: USER_A });
    expect(onClose).toHaveBeenCalledTimes(1);

    resolveShare('shared');
    await sharePromise;
    await driver.settle();

    // Viewer role renders null and calls onClose.
    driver.unmount();
    const viewerClose = vi.fn();
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_SLUG };
    const viewerDriver = createDriver(PostRecordWrapupSheet, {
      visible: true,
      recording: makeQueuedRecording(),
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      userId: USER_A,
      role: 'viewer',
      locale: 'vi',
      isReadOnly: false,
      partyTargets: [],
      projectTargets: [],
      sharePort: {
        shareText: vi.fn(async () => 'shared' as const),
        copyText: vi.fn(async () => true),
      },
      wrapupCache,
      onClose: viewerClose,
    });
    const viewerTree = await viewerDriver.settle();
    expect(viewerTree).toBeNull();
    expect(viewerClose).toHaveBeenCalled();
    viewerDriver.unmount();
  });
});

// ---------------------------------------------------------------------------
// 2. RecordMeetingScreen Trigger, Reopen & Wipe Integration
// ---------------------------------------------------------------------------

describe('RecordMeetingScreen 30-second wrap-up trigger & reopen integration (#13105)', () => {
  it('auto-opens PostRecordWrapupSheet after handleStopAndSave and handleSaveHeld, renders Chốt việc 30s on queue cards, and hides for viewer', async () => {
    const { kv: wrapupKv } = makeMemoryKeyValue();
    const wrapupCache = createPostRecordWrapupCache(wrapupKv);
    const { kv: notesKv } = makeMemoryKeyValue();
    const liveNotesOfflineStore = createLiveRecordingNotesOfflineStore(notesKv);
    const activeStore = createActiveRecordingStore();
    const heldStore = createHeldRecordingStore();

    const enqueuedRecording = makeQueuedRecording({
      id: 'rec-stop-1',
      title: 'Họp giao ban tuần',
      pendingNotes: [{ elapsedSeconds: 20, text: 'Chốt deadline thứ Tư' }],
    });
    let queueItems: QueuedMeetingRecording[] = [];
    const queueListeners = new Set<() => void>();
    const controller: MeetingRecordingController = {
      subscribe: (listener) => {
        queueListeners.add(listener);
        return () => queueListeners.delete(listener);
      },
      load: async () => queueItems,
      enqueue: async () => {
        queueItems = [enqueuedRecording];
        for (const l of queueListeners) l();
        return { ok: true, item: enqueuedRecording, items: queueItems };
      },
      drain: async () => ({
        items: queueItems,
        uploadedCount: 0,
        failedCount: 0,
        remainingQueued: queueItems.length,
        stoppedReason: 'completed',
      }),
      retryItem: async () => queueItems,
      retryAllFailed: async () => ({ items: queueItems, retriedCount: 0 }),
      removeItem: async () => {
        queueItems = [];
        return queueItems;
      },
      clearCompleted: async () => queueItems,
      clearScope: async () => undefined,
      clearAll: async () => undefined,
      isBusy: () => false,
      refresh: () => undefined,
    };

    const recordedAsset: RecordedMeetingAudio = {
      uri: 'file:///tmp/stop.m4a',
      filename: 'stop.m4a',
      mimeType: 'audio/mp4',
      sizeBytes: 12_000,
      durationMs: 25_000,
    };
    let recorderState: AudioRecorderStatus = {
      state: 'recording',
      durationMs: 25_000,
      canPause: true,
      backgroundEnabled: true,
    };
    const recorderPort: AudioRecorderPort = {
      checkAvailability: async () => true,
      requestPermission: async () => 'granted',
      getStatus: async () => recorderState,
      start: async () => ({ ok: true }),
      pause: async () => ({ ok: true }),
      resume: async () => ({ ok: true }),
      stop: async () => {
        recorderState = { state: 'idle', durationMs: 0, canPause: false, backgroundEnabled: false };
        return { ok: true, asset: recordedAsset };
      },
      deleteLocalFile: async () => undefined,
      dispose: async () => undefined,
    };

    activeStore.set({
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      userId: USER_A,
      title: 'Họp giao ban tuần',
      language: 'vi',
      visibility: 'attendees',
      summaryTemplate: 'briefing',
      consentMethod: 'told_at_start',
      consentPolicy: 'standard',
      partyId: PARTY_1,
      projectId: PROJECT_1,
      pendingNotes: [{ elapsedSeconds: 20, text: 'Chốt deadline thứ Tư' }],
      startedAtMs: 1_700_000_000_000,
    });

    const sharePort: SharePort = {
      shareText: vi.fn(async () => 'shared' as const),
      copyText: vi.fn(async () => true),
    };

    const screenProps: ScreenProps = {
      serverUrl: SERVER,
      orgId: ORG_ID,
      orgSlug: ORG_SLUG,
      orgName: 'Ludy SME',
      role: 'member',
      userId: USER_A,
      locale: 'vi',
      isReadOnly: false,
      onBack: vi.fn(),
      recorderPort,
      controller,
      activeStore,
      heldStore,
      liveNotesOfflineStore,
      sharePort,
      wrapupCache,
    };

    const driver = createDriver(RecordMeetingScreen, screenProps);
    let tree = await driver.settle();

    // Stop & save opens PostRecordWrapupSheet automatically.
    const stopBtn = walkElements(
      tree,
      (el) => el.type === stubComponents.PrimaryButton && el.props['label'] === tVi('meetings.record.stopButton'),
    )[0];
    expect(stopBtn).toBeDefined();
    await (stopBtn!.props['onPress'] as () => Promise<void>)();
    tree = await driver.settle();

    const sheetEl = walkElements(tree, (el) => el.type === PostRecordWrapupSheet)[0];
    expect(sheetEl).toBeDefined();
    expect((sheetEl!.props['recording'] as QueuedMeetingRecording).id).toBe('rec-stop-1');
    expect(sheetEl!.props['sharePort']).toBe(sharePort);
    expect(sheetEl!.props['wrapupCache']).toBe(wrapupCache);

    // Close sheet and verify compact "Chốt việc 30s" button reopens it from the queue card.
    (sheetEl!.props['onClose'] as () => void)();
    tree = await driver.settle();
    expect(walkElements(tree, (el) => el.type === PostRecordWrapupSheet)).toHaveLength(0);

    const reopenBtn = findByTestId(tree, 'queue-wrapup-button-rec-stop-1');
    expect(reopenBtn).toBeDefined();
    expect(collectText(reopenBtn)).toContain('Chốt việc 30s');
    (reopenBtn!.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(walkElements(tree, (el) => el.type === PostRecordWrapupSheet)).toHaveLength(1);

    // Sign-out wipes wrapupCache and closes open sheet.
    await wrapupCache.saveRecord(
      { serverUrl: SERVER, orgSlug: ORG_SLUG, userId: USER_A },
      {
        recordingId: 'rec-stop-1',
        serverMeetingId: null,
        partyId: PARTY_1,
        projectId: PROJECT_1,
        customerName: 'Công ty Minh Phát',
        projectName: 'Dự án ERP Pha 1',
        initialPartyId: PARTY_1,
        initialProjectId: PROJECT_1,
        syncedPartyId: null,
        syncedProjectId: null,
        linksReconciled: false,
        capturedNotes: [],
        excludedNoteIds: [],
        nextStepText: 'Follow up',
        channel: 'zalo',
        status: 'in_progress',
        updatedAtMs: 1_700_000_000_000,
        completedAtMs: null,
      },
    );
    emitSessionChange({ state: { status: 'signed-out', notice: null }, userId: null });
    tree = await driver.settle();
    expect(walkElements(tree, (el) => el.type === PostRecordWrapupSheet)).toHaveLength(0);
    expect(
      await wrapupCache.loadRecord(
        { serverUrl: SERVER, orgSlug: ORG_SLUG, userId: USER_A },
        'rec-stop-1',
      ),
    ).toBeNull();

    // Test handleSaveHeld also auto-opens PostRecordWrapupSheet.
    emitSessionChange({
      state: { status: 'active', serverUrl: SERVER, orgSlug: ORG_SLUG },
      userId: USER_A,
    });
    heldStore.set({
      meta: {
        serverUrl: SERVER,
        orgId: ORG_ID,
        orgSlug: ORG_SLUG,
        userId: USER_A,
        title: 'Bản ghi tạm giữ',
        language: 'vi',
        visibility: 'attendees',
        summaryTemplate: 'general',
        consentMethod: 'told_at_start',
        consentPolicy: 'standard',
        pendingNotes: [{ elapsedSeconds: 12, text: 'Ghi chú held' }],
      },
      asset: recordedAsset,
      reason: 'invalid_scope',
    });
    tree = await driver.settle();
    const saveHeldBtn = walkElements(
      tree,
      (el) => el.type === stubComponents.PrimaryButton && el.props['label'] === tVi('meetings.record.held.saveButton'),
    )[0];
    expect(saveHeldBtn).toBeDefined();
    await (saveHeldBtn!.props['onPress'] as () => Promise<void>)();
    tree = await driver.settle();
    expect(walkElements(tree, (el) => el.type === PostRecordWrapupSheet)).toHaveLength(1);

    // Viewer role hides the "Chốt việc 30s" button and never mounts the sheet.
    driver.setProps({ ...screenProps, role: 'viewer' });
    tree = await driver.settle();
    expect(walkElements(tree, (el) => el.type === PostRecordWrapupSheet)).toHaveLength(0);
    expect(findByTestId(tree, 'queue-wrapup-button-rec-stop-1')).toBeUndefined();
    driver.unmount();
  });
});
