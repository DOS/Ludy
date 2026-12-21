// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Mobile RecordMeetingScreen (#10933):
// (1) Fenced onKernelError & strict userId/epoch query binding for policyQuery and linkTargetsQuery,
// (2) sessionMoved() sign-out false-negative fix & scope/epoch/identity fenced handleDiscardHeld,
// (3) Synchronous actionLockRef + tenant-safe activeStore.update + invisible-char/NFC noteDraft scrubbing,
// (4) Synchronous tap locks on onBack/onOpenMeeting & epoch-checked onRecordingUploaded in ctrl.subscribe,
// (5) Accessible live regions (assertive/alert on danger/error banners, polite on warning/status banners).

import type { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type { AudioRecorderPort, AudioRecorderStatus, RecordedMeetingAudio } from '../src/platform/audio-recorder.ts';
import {
  createActiveRecordingStore,
  createHeldRecordingStore,
  type ActiveRecordingSessionMeta,
  type HeldRecording,
} from '../src/screens/meetings/active-recording.ts';
import type { MeetingLinkTargets } from '../src/screens/meetings/model.ts';
import { NOTES_BODY_MAX, type MeetingConsentPolicy } from '../src/screens/meetings/recording-model.ts';
import type { MeetingRecordingScope, QueuedMeetingRecording } from '../src/screens/meetings/recording-queue.ts';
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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

type QueryKind = 'consent-policy' | 'link-targets';

interface MockQueryState {
  data: unknown;
  isPending: boolean;
  isError: boolean;
  dataUpdatedAt: number;
}

interface RegisteredQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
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
  externalStores: [] as Array<ExternalStoreRecord | undefined>,
  externalStoreCursor: 0,
  dirty: false,
}));

const runtimeHarness = vi.hoisted(() => ({
  epoch: 1,
  reportKernelError: vi.fn(),
  rememberVerifiedOrgId: vi.fn(async () => undefined),
  resolveVerifiedOrgId: vi.fn(async () => null as string | null),
  sweepState: vi.fn(async () => ({ expiryEpoch: 1_700_000_000_000 })),
  consentPolicyGet: vi.fn(async () => ({ policy: 'standard' as MeetingConsentPolicy })),
}));

const actionsMock = vi.hoisted(() => ({
  loadMeetingLinkTargets: vi.fn(),
}));

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  invalidateQueries: vi.fn(async () => undefined),
  registered: new Map<QueryKind, RegisteredQuery>(),
  states: {
    'consent-policy': {
      data: { policy: 'standard' as MeetingConsentPolicy },
      isPending: false,
      isError: false,
      dataUpdatedAt: 1000,
    },
    'link-targets': {
      data: { projects: [], parties: [] } as MeetingLinkTargets,
      isPending: false,
      isError: false,
      dataUpdatedAt: 1000,
    },
  } as Record<QueryKind, MockQueryState>,
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const ScrollView = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const View = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const CheckboxRow = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const DangerButton = (props: Record<string, unknown>) => props;
  const LinkButton = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  const Title = (props: Record<string, unknown>) => props;
  return {
    ActivityIndicator,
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
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => undefined }),
  },
  Pressable: stubComponents.Pressable,
  ScrollView: stubComponents.ScrollView,
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
}));

vi.mock('../src/platform/audio-recorder.ts', () => ({
  deviceAudioRecorder: {
    checkAvailability: async () => true,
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
  const translate = makeTranslator('vi');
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
    },
    session: {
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
  loadMeetingLinkTargets: (...args: unknown[]) => actionsMock.loadMeetingLinkTargets(...args),
}));

const { RecordMeetingScreen, sanitizeNoteDraft } = await import(
  '../src/screens/meetings/RecordMeetingScreen.tsx'
);

type ScreenProps = Parameters<typeof RecordMeetingScreen>[0];

const MOBILE_ROOT = join(import.meta.dirname, '..');
const t = createTranslator('vi');
const SERVER = 'https://api.example.test';
const OTHER_SERVER = 'https://other.example.test';
const ORG_ID_A = '11111111-1111-4111-8111-111111111111';
const ORG_ID_B = '22222222-2222-4222-8222-222222222222';
const ORG_SLUG_A = 'org-alpha';
const ORG_SLUG_B = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_UUID = '00000000-0000-4000-8000-000000000901';
const AGENDA_UUID = '00000000-0000-4000-8000-000000000902';

function makeAsset(overrides: Partial<RecordedMeetingAudio> = {}): RecordedMeetingAudio {
  return {
    uri: 'file:///tmp/meeting-1.m4a',
    filename: 'meeting-1.m4a',
    mimeType: 'audio/mp4',
    sizeBytes: 2048,
    durationMs: 12_000,
    ...overrides,
  };
}

function makeActiveMeta(overrides: Partial<ActiveRecordingSessionMeta> = {}): ActiveRecordingSessionMeta {
  return {
    serverUrl: SERVER,
    orgId: ORG_ID_A,
    orgSlug: ORG_SLUG_A,
    userId: USER_A,
    title: 'Họp giao ban',
    language: 'vi',
    visibility: 'attendees',
    summaryTemplate: 'general',
    consentMethod: 'told_at_start',
    consentPolicy: 'standard',
    pendingNotes: [],
    ...overrides,
  };
}

function makeHeld(overrides: Partial<HeldRecording> = {}): HeldRecording {
  return {
    meta: makeActiveMeta(),
    asset: makeAsset(),
    reason: 'queue_full',
    ...overrides,
  };
}

function makeQueueItem(overrides: Partial<QueuedMeetingRecording> = {}): QueuedMeetingRecording {
  return {
    id: 'rec-1',
    idempotencyKey: 'idem-1',
    title: 'Họp tuần',
    language: 'vi',
    visibility: 'attendees',
    summaryTemplate: 'general',
    consentMethod: 'told_at_start',
    consentNoticeVersion: '2026-11-v1',
    consentConfirmed: true,
    filename: 'meeting-1.m4a',
    mimeType: 'audio/mp4',
    sizeBytes: 4096,
    lengthSeconds: 60,
    uri: 'file:///tmp/rec-1.m4a',
    status: 'uploaded',
    attempts: 1,
    nextRetryAt: null,
    retryable: false,
    lastErrorCode: null,
    serverMeetingId: MEETING_UUID,
    serverFileId: 'file-1',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  };
}

function createFakeRecorder(initialStatus?: Partial<AudioRecorderStatus>) {
  let status: AudioRecorderStatus = {
    state: 'idle',
    durationMs: 0,
    canPause: false,
    backgroundEnabled: false,
    ...initialStatus,
  };
  const port: AudioRecorderPort = {
    checkAvailability: vi.fn(async () => true),
    requestPermission: vi.fn(async () => 'granted' as const),
    getStatus: vi.fn(async () => ({ ...status })),
    start: vi.fn(async () => {
      status = { state: 'recording', durationMs: 0, canPause: true, backgroundEnabled: true };
      return { ok: true as const };
    }),
    pause: vi.fn(async () => {
      status = { ...status, state: 'paused' };
      return { ok: true as const };
    }),
    resume: vi.fn(async () => {
      status = { ...status, state: 'recording' };
      return { ok: true as const };
    }),
    stop: vi.fn(async () => {
      status = { state: 'idle', durationMs: 0, canPause: false, backgroundEnabled: false };
      return { ok: true as const, asset: makeAsset() };
    }),
    deleteLocalFile: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
  };
  return {
    port,
    setStatus(next: AudioRecorderStatus) {
      status = next;
    },
  };
}

function createFakeController(initialItems: QueuedMeetingRecording[] = []) {
  let items = [...initialItems];
  const listeners = new Set<() => void>();
  const controller: MeetingRecordingController = {
    load: vi.fn(async (_scope: MeetingRecordingScope) => [...items]),
    enqueue: vi.fn(async () => {
      const item = makeQueueItem({ status: 'queued' });
      return { ok: true as const, item, items: [...items, item] };
    }),
    drain: vi.fn(async () => ({
      items: [...items],
      uploadedCount: 0,
      failedCount: 0,
      remainingQueued: 0,
      stoppedReason: 'completed' as const,
    })),
    retryItem: vi.fn(async () => [...items]),
    retryAllFailed: vi.fn(async () => ({ items: [...items], retriedCount: 0 })),
    removeItem: vi.fn(async () => [...items]),
    clearCompleted: vi.fn(async () => [...items]),
    clearScope: vi.fn(async () => undefined),
    clearAll: vi.fn(async () => undefined),
    isBusy: () => false,
    refresh: vi.fn(),
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };
  return {
    controller,
    setItems(next: QueuedMeetingRecording[]) {
      items = [...next];
    },
    emit() {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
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

function findByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, component).find((el) => el.props['label'] === label);
}

function requireByLabel(
  node: ReactNode,
  component: unknown,
  label: string,
): ReactElement<Record<string, unknown>> {
  const found = findByLabel(node, component, label);
  if (!found) {
    throw new Error(`Expected element with label "${label}"`);
  }
  return found;
}

function findLiveViewsContaining(
  node: ReactNode,
  textSubstring: string,
): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.View).filter((view) => {
    if (!view.props['accessibilityLiveRegion']) return false;
    const combined = collectText(view).join(' ');
    return combined.includes(textSubstring);
  });
}

function createScreenDriver() {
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

  let latestProps: ScreenProps | null = null;
  let latestTree: ReactElement<Record<string, unknown>> | null = null;

  function renderOnce(props: ScreenProps): ReactElement<Record<string, unknown>> {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.callbackCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.externalStoreCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = RecordMeetingScreen(props) as ReactElement<Record<string, unknown>>;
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

  function render(props: ScreenProps): ReactElement<Record<string, unknown>> {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('RecordMeetingScreen exceeded render convergence limit');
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
    for (let round = 0; round < 8; round += 1) {
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
      if (!hookDriver.dirty) break;
      flushDirty();
    }
    return flushDirty();
  }

  function unmount(): void {
    for (const rec of hookDriver.effects) {
      if (rec && typeof rec.cleanup === 'function') {
        rec.cleanup();
      }
    }
    hookDriver.effects = [];
    for (const storeRec of hookDriver.externalStores) {
      if (storeRec) {
        storeRec.unsub();
      }
    }
    hookDriver.externalStores = [];
  }

  return { render, flushDirty, settle, unmount };
}

let activeDriver: ReturnType<typeof createScreenDriver> | null = null;

function makeProps(overrides: Partial<ScreenProps> = {}): ScreenProps {
  const fakeRecorder = createFakeRecorder();
  const fakeCtrl = createFakeController();
  return {
    serverUrl: SERVER,
    orgId: ORG_ID_A,
    orgSlug: ORG_SLUG_A,
    orgName: 'Alpha Co',
    role: 'owner',
    userId: USER_A,
    locale: 'vi',
    isReadOnly: false,
    onBack: vi.fn(),
    onRecordingUploaded: vi.fn(),
    onOpenMeeting: vi.fn(),
    recorderPort: fakeRecorder.port,
    controller: fakeCtrl.controller,
    activeStore: createActiveRecordingStore(),
    heldStore: createHeldRecordingStore(),
    ...overrides,
  };
}

beforeEach(() => {
  runtimeHarness.epoch = 1;
  runtimeHarness.reportKernelError.mockReset();
  runtimeHarness.rememberVerifiedOrgId.mockReset().mockResolvedValue(undefined);
  runtimeHarness.resolveVerifiedOrgId.mockReset().mockResolvedValue(null);
  runtimeHarness.sweepState.mockReset().mockResolvedValue({ expiryEpoch: 1_700_000_000_000 });
  runtimeHarness.consentPolicyGet.mockReset().mockResolvedValue({ policy: 'standard' });
  actionsMock.loadMeetingLinkTargets.mockReset().mockResolvedValue({ projects: [], parties: [] });
  queryHarness.invalidateQueries.mockReset().mockResolvedValue(undefined);
  queryHarness.qc = {
    invalidateQueries: queryHarness.invalidateQueries,
  } as unknown as QueryClient;
  queryHarness.registered.clear();
  queryHarness.states['consent-policy'] = {
    data: { policy: 'standard' },
    isPending: false,
    isError: false,
    dataUpdatedAt: 1000,
  };
  queryHarness.states['link-targets'] = {
    data: { projects: [], parties: [] },
    isPending: false,
    isError: false,
    dataUpdatedAt: 1000,
  };
});

afterEach(() => {
  activeDriver?.unmount();
  activeDriver = null;
});

describe('RecordMeetingScreen hardening (#10933)', () => {
  describe('1. Fenced onKernelError & strict userId/epoch query binding', () => {
    it('includes userId and queue epoch in policyQuery and linkTargetsQuery keys and disables both when userId is missing', () => {
      activeDriver = createScreenDriver();
      const baseProps = makeProps();

      activeDriver.render(baseProps);
      const policyOnline = queryHarness.registered.get('consent-policy');
      const linkOnline = queryHarness.registered.get('link-targets');
      expect(policyOnline?.queryKey).toEqual(['meetings', 'consent-policy', SERVER, ORG_SLUG_A, USER_A, 1]);
      expect(linkOnline?.queryKey).toEqual(['meetings', 'link-targets', SERVER, ORG_SLUG_A, USER_A, 1]);
      expect(policyOnline?.enabled).toBe(true);
      expect(linkOnline?.enabled).toBe(true);

      // Epoch bump changes query keys immediately so prior session cache cannot leak.
      runtimeHarness.epoch = 2;
      activeDriver.render(baseProps);
      expect(queryHarness.registered.get('consent-policy')?.queryKey).toEqual([
        'meetings',
        'consent-policy',
        SERVER,
        ORG_SLUG_A,
        USER_A,
        2,
      ]);
      expect(queryHarness.registered.get('link-targets')?.queryKey).toEqual([
        'meetings',
        'link-targets',
        SERVER,
        ORG_SLUG_A,
        USER_A,
        2,
      ]);

      // Null or whitespace-only userId disables both queries.
      for (const emptyUser of [null, '', '   ']) {
        activeDriver.render({ ...baseProps, userId: emptyUser });
        expect(queryHarness.registered.get('consent-policy')?.enabled).toBe(false);
        expect(queryHarness.registered.get('link-targets')?.enabled).toBe(false);
      }
    });

    it('fences linkTargetsQuery onKernelError by mount state, (serverUrl, orgSlug, userId), queue epoch, and abort signal', async () => {
      activeDriver = createScreenDriver();
      const baseProps = makeProps();
      activeDriver.render(baseProps);

      const capturedHandlers: Array<(err: unknown) => void> = [];
      actionsMock.loadMeetingLinkTargets.mockImplementation(
        async (deps: { onKernelError?: (err: unknown) => void }) => {
          if (deps.onKernelError) capturedHandlers.push(deps.onKernelError);
          return { projects: [], parties: [] };
        },
      );

      // Same active scope/epoch/mounted: error reports to session.
      const linkQuery = queryHarness.registered.get('link-targets');
      expect(linkQuery).toBeDefined();
      const ac1 = new AbortController();
      await linkQuery!.queryFn({ signal: ac1.signal });
      const err401 = Object.assign(new Error('Unauthorized'), { status: 401 });
      capturedHandlers[0]?.(err401);
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
      expect(runtimeHarness.reportKernelError).toHaveBeenLastCalledWith(err401);

      // Aborted signal suppresses late error.
      ac1.abort();
      capturedHandlers[0]?.(err401);
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

      // Epoch bump suppresses late error even on same props.
      const ac2 = new AbortController();
      await linkQuery!.queryFn({ signal: ac2.signal });
      const handler2 = capturedHandlers[1]!;
      runtimeHarness.epoch = 9;
      handler2(err401);
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

      // Org switch suppresses late error from prior org.
      runtimeHarness.epoch = 10;
      activeDriver.render(baseProps);
      await queryHarness.registered.get('link-targets')!.queryFn({ signal: new AbortController().signal });
      const handler3 = capturedHandlers[2]!;
      activeDriver.render({ ...baseProps, orgSlug: ORG_SLUG_B, orgId: ORG_ID_B });
      handler3(err401);
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

      // User switch suppresses late error from prior user.
      await queryHarness.registered.get('link-targets')!.queryFn({ signal: new AbortController().signal });
      const handler4 = capturedHandlers[3]!;
      activeDriver.render({ ...baseProps, orgSlug: ORG_SLUG_B, orgId: ORG_ID_B, userId: USER_B });
      handler4(err401);
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

      // Server switch suppresses late error from prior server.
      await queryHarness.registered.get('link-targets')!.queryFn({ signal: new AbortController().signal });
      const handler5 = capturedHandlers[4]!;
      activeDriver.render({
        ...baseProps,
        serverUrl: OTHER_SERVER,
        orgSlug: ORG_SLUG_B,
        orgId: ORG_ID_B,
        userId: USER_B,
      });
      handler5(err401);
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);

      // Unmount suppresses late error.
      await queryHarness.registered.get('link-targets')!.queryFn({ signal: new AbortController().signal });
      const handler6 = capturedHandlers[5]!;
      activeDriver.unmount();
      handler6(err401);
      expect(runtimeHarness.reportKernelError).toHaveBeenCalledTimes(1);
    });
  });

  describe('2. sessionMoved() sign-out false negative & fenced handleDiscardHeld', () => {
    it('treats scopeKey clearing to empty string during handleStopAndSave as moved (deletes file, does not hold or enqueue)', async () => {
      const activeStore = createActiveRecordingStore();
      const heldStore = createHeldRecordingStore();
      activeStore.set(makeActiveMeta());

      const stopDeferred = createDeferred<{ ok: true; asset: RecordedMeetingAudio }>();
      const fakeRecorder = createFakeRecorder({
        state: 'recording',
        durationMs: 5_000,
        canPause: true,
        backgroundEnabled: true,
      });
      fakeRecorder.port.stop = vi.fn(() => stopDeferred.promise);
      const fakeCtrl = createFakeController();

      const props = makeProps({
        recorderPort: fakeRecorder.port,
        controller: fakeCtrl.controller,
        activeStore,
        heldStore,
      });

      activeDriver = createScreenDriver();
      activeDriver.render(props);
      let tree = await activeDriver.settle();

      const stopBtn = requireByLabel(tree, stubComponents.PrimaryButton, t('meetings.record.stopButton'));
      (stopBtn.props['onPress'] as () => void)();

      // Simulate orgId clearing (sign-out / org clear) while recorder.stop() is in flight:
      // scopeKeyRef.current transitions from non-empty to '' even before tenantScopeRef changes.
      activeDriver.render({ ...props, orgId: null });
      await activeDriver.settle();

      stopDeferred.resolve({ ok: true, asset: makeAsset({ uri: 'file:///tmp/signout-race.m4a' }) });
      tree = await activeDriver.settle();

      expect(fakeRecorder.port.deleteLocalFile).toHaveBeenCalledWith('file:///tmp/signout-race.m4a');
      expect(heldStore.get()).toBeNull();
      expect(fakeCtrl.controller.enqueue).not.toHaveBeenCalled();
      expect(collectText(tree).join(' ')).not.toContain(t('meetings.record.savedQueued'));
    });

    it('fences handleDiscardHeld by scope/epoch and clears heldStore only when heldStore.get() still matches currentHeld', async () => {
      const heldA = makeHeld({ asset: makeAsset({ uri: 'file:///tmp/held-a.m4a' }) });
      const heldB = makeHeld({
        meta: makeActiveMeta({ orgId: ORG_ID_B, orgSlug: ORG_SLUG_B, userId: USER_B, title: 'Other session' }),
        asset: makeAsset({ uri: 'file:///tmp/held-b.m4a' }),
      });

      // Case A: epoch bumps between Tap 1 and Tap 2 with held entry unchanged -> neither clears heldStore nor deletes file.
      {
        const heldStore = createHeldRecordingStore();
        heldStore.set(heldA);
        const fakeRecorder = createFakeRecorder();
        const props = makeProps({ recorderPort: fakeRecorder.port, heldStore });

        activeDriver = createScreenDriver();
        activeDriver.render(props);
        let tree = await activeDriver.settle();

        // Tap 1 enters confirmation.
        const discardBtn1 = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.held.discardButton'));
        (discardBtn1.props['onPress'] as () => void)();
        tree = await activeDriver.settle();
        expect(heldStore.get()).toEqual(heldA);

        // Epoch moves before Tap 2 even while heldA is still in store.
        runtimeHarness.epoch += 1;
        const discardBtn2 = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.held.discardButton'));
        (discardBtn2.props['onPress'] as () => void)();
        await activeDriver.settle();

        expect(heldStore.get()).toEqual(heldA);
        expect(fakeRecorder.port.deleteLocalFile).not.toHaveBeenCalled();
        activeDriver.unmount();
        activeDriver = null;
      }

      // Case B: same epoch/scope, but heldStore was replaced with another recording before Tap 2 -> neither clears nor deletes.
      {
        const heldStore = createHeldRecordingStore();
        heldStore.set(heldA);
        const fakeRecorder = createFakeRecorder();
        const props = makeProps({ recorderPort: fakeRecorder.port, heldStore });

        activeDriver = createScreenDriver();
        activeDriver.render(props);
        let tree = await activeDriver.settle();

        const discardBtn1 = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.held.discardButton'));
        (discardBtn1.props['onPress'] as () => void)();
        tree = await activeDriver.settle();

        // Replace heldStore before Tap 2 executes on stale closure.
        heldStore.set(heldB);
        const discardBtn2 = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.held.discardButton'));
        (discardBtn2.props['onPress'] as () => void)();
        await activeDriver.settle();

        expect(heldStore.get()).toEqual(heldB);
        expect(fakeRecorder.port.deleteLocalFile).not.toHaveBeenCalled();
        activeDriver.unmount();
        activeDriver = null;
      }

      // Case C: same epoch/scope and heldStore matches -> clears heldA before async delete, protecting any new heldB stored during delete.
      {
        const heldStore = createHeldRecordingStore();
        heldStore.set(heldA);
        const delDeferred = createDeferred<void>();
        const fakeRecorder = createFakeRecorder();
        fakeRecorder.port.deleteLocalFile = vi.fn(() => delDeferred.promise);
        const props = makeProps({ recorderPort: fakeRecorder.port, heldStore });

        activeDriver = createScreenDriver();
        activeDriver.render(props);
        let tree = await activeDriver.settle();

        const discardBtn1 = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.held.discardButton'));
        (discardBtn1.props['onPress'] as () => void)();
        tree = await activeDriver.settle();

        const discardBtn2 = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.held.discardButton'));
        (discardBtn2.props['onPress'] as () => void)();
        expect(heldStore.get()).toBeNull();
        expect(fakeRecorder.port.deleteLocalFile).toHaveBeenCalledWith('file:///tmp/held-a.m4a');

        // A new recording held while file deletion finishes stays intact.
        heldStore.set(heldB);
        delDeferred.resolve(undefined);
        await activeDriver.settle();
        expect(heldStore.get()).toEqual(heldB);
      }
    });
  });

  describe('3. Tenant-safe activeStore mutations & invisible-char scrubbing', () => {
    it('scrubs invisible/bidi/control chars and normalizes NFC in sanitizeNoteDraft', () => {
      expect(sanitizeNoteDraft('')).toBe('');
      expect(sanitizeNoteDraft('   \t\n\u2028\u2029  ')).toBe('');
      expect(sanitizeNoteDraft('\u200b\u200c\u200d\u202e\u2066\u2069\ufeff\u0000\u0007\u001f\u3164\u2800')).toBe('');
      expect(sanitizeNoteDraft('\u200b  Cho\u0302\u0301t\ngia\u0301\u202e  ')).toBe('Chốt giá');
      expect(sanitizeNoteDraft('e\u0301')).toBe('é');
    });

    it('disables Add Note for invisible-only drafts and blocks handleAddQuickNote from mutating activeStore', async () => {
      const activeStore = createActiveRecordingStore();
      activeStore.set(makeActiveMeta());
      const fakeRecorder = createFakeRecorder({
        state: 'recording',
        durationMs: 15_000,
        canPause: true,
        backgroundEnabled: true,
      });
      const props = makeProps({ recorderPort: fakeRecorder.port, activeStore });

      activeDriver = createScreenDriver();
      activeDriver.render(props);
      let tree = await activeDriver.settle();

      const noteInput = findElementsByType(tree, stubComponents.TextInput).find(
        (el) => el.props['accessibilityLabel'] === t('meetings.record.quickNoteLabel'),
      );
      expect(noteInput).toBeDefined();

      // Enter invisible/bidi/control-only draft.
      (noteInput!.props['onChangeText'] as (v: string) => void)('\u200b\u202e\u0007\u2028\u2029');
      tree = activeDriver.flushDirty();

      const addNoteBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.addNoteButton'));
      expect(addNoteBtn.props['disabled']).toBe(true);

      // Even if onSubmitEditing fires directly, activeStore is NOT mutated.
      const updatedInput = findElementsByType(tree, stubComponents.TextInput).find(
        (el) => el.props['accessibilityLabel'] === t('meetings.record.quickNoteLabel'),
      );
      (updatedInput!.props['onSubmitEditing'] as () => void)();
      expect(activeStore.get()?.pendingNotes).toEqual([]);

      // Valid NFD + bidi text is scrubbed and normalized to NFC, and synchronous double-tap appends once.
      (updatedInput!.props['onChangeText'] as (v: string) => void)('\u200b  Cho\u0302\u0301t gia\u0301\u202e  ');
      tree = activeDriver.flushDirty();
      const enabledAddBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.addNoteButton'));
      expect(enabledAddBtn.props['disabled']).toBe(false);
      (enabledAddBtn.props['onPress'] as () => void)();
      (enabledAddBtn.props['onPress'] as () => void)();
      expect(activeStore.get()?.pendingNotes).toEqual([{ elapsedSeconds: 15, text: 'Chốt giá' }]);
    });

    it('guards handleAddBookmark and handleAddQuickNote with synchronous actionLockRef and recordingBelongsTo inside activeStore.update', async () => {
      const activeStore = createActiveRecordingStore();
      activeStore.set(makeActiveMeta());
      const pauseDeferred = createDeferred<{ ok: true }>();
      const fakeRecorder = createFakeRecorder({
        state: 'recording',
        durationMs: 20_000,
        canPause: true,
        backgroundEnabled: true,
      });
      fakeRecorder.port.pause = vi.fn(() => pauseDeferred.promise);
      const props = makeProps({ recorderPort: fakeRecorder.port, activeStore });

      activeDriver = createScreenDriver();
      activeDriver.render(props);
      let tree = await activeDriver.settle();

      // Fill a valid note draft before triggering pause.
      const noteInput = findElementsByType(tree, stubComponents.TextInput).find(
        (el) => el.props['accessibilityLabel'] === t('meetings.record.quickNoteLabel'),
      );
      (noteInput!.props['onChangeText'] as (v: string) => void)('Ghi chú thử');
      tree = activeDriver.flushDirty();

      const pauseBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.pauseButton'));
      const bookmarkBtn = requireByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.record.bookmarkButton', { time: '[00:20]' }),
      );
      const addNoteBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.addNoteButton'));

      // Trigger pause (acquires actionLockRef.current synchronously BEFORE React re-renders busyAction).
      (pauseBtn.props['onPress'] as () => void)();
      (bookmarkBtn.props['onPress'] as () => void)();
      (addNoteBtn.props['onPress'] as () => void)();
      expect(activeStore.get()?.pendingNotes).toEqual([]);

      pauseDeferred.resolve({ ok: true });
      tree = await activeDriver.settle();

      // Now swap activeStore to a different tenant's recording without re-rendering stale handlers:
      // recordingBelongsTo(current, scopeIdentityRef.current) inside activeStore.update must refuse mutation.
      const foreignMeta = makeActiveMeta({ orgId: ORG_ID_B, orgSlug: ORG_SLUG_B, userId: USER_B, pendingNotes: [] });
      activeStore.set(foreignMeta);
      const staleBookmarkBtn = requireByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.record.bookmarkButton', { time: '[00:20]' }),
      );
      const staleAddNoteBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.addNoteButton'));
      (staleBookmarkBtn.props['onPress'] as () => void)();
      (staleAddNoteBtn.props['onPress'] as () => void)();
      expect(activeStore.get()?.pendingNotes).toEqual([]);
      expect(activeStore.get()?.orgSlug).toBe(ORG_SLUG_B);
    });
  });

  describe('4. Synchronous tap locks on onBack / onOpenMeeting & epoch-checked onRecordingUploaded', () => {
    it('blocks onBack synchronously while startLockRef/actionLockRef is held and prevents duplicate back calls', async () => {
      const startLoadDeferred = createDeferred<QueuedMeetingRecording[]>();
      const fakeCtrl = createFakeController();
      let loadCalls = 0;
      fakeCtrl.controller.load = vi.fn(() => {
        loadCalls += 1;
        if (loadCalls === 1) return Promise.resolve([]);
        return startLoadDeferred.promise;
      });
      const onBack = vi.fn();
      const props = makeProps({ controller: fakeCtrl.controller, onBack });

      activeDriver = createScreenDriver();
      activeDriver.render(props);
      let tree = await activeDriver.settle();

      // Set meeting title so Start button is enabled.
      const titleInput = findElementsByType(tree, stubComponents.TextInput).find(
        (el) => el.props['accessibilityLabel'] === t('meetings.record.meetingTitleLabel'),
      );
      (titleInput!.props['onChangeText'] as (v: string) => void)('Họp sáng');
      tree = activeDriver.flushDirty();

      const startBtn = requireByLabel(tree, stubComponents.PrimaryButton, t('meetings.record.startButton'));
      const backBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.back'));

      // Start acquires startLockRef + actionLockRef synchronously before re-render.
      (startBtn.props['onPress'] as () => void)();
      (backBtn.props['onPress'] as () => void)();
      expect(onBack).not.toHaveBeenCalled();

      // Resolve start's queue check with a full queue (15 items) so recording stays idle and danger feedback renders.
      const fullQueue = Array.from({ length: 15 }, (_, idx) =>
        makeQueueItem({ id: `full-${idx}`, status: 'queued', serverMeetingId: null }),
      );
      startLoadDeferred.resolve(fullQueue);
      tree = await activeDriver.settle();

      // Danger feedback banner exposes assertive live region and alert role.
      const feedbackViews = findLiveViewsContaining(
        tree,
        t('meetings.record.error.queueFull', { max: '15' }),
      );
      const alertFeedback = feedbackViews.find(
        (v) => v.props['accessibilityRole'] === 'alert' && v.props['accessibilityLiveRegion'] === 'assertive',
      );
      expect(alertFeedback).toBeDefined();

      // Now back succeeds once, and a synchronous double-tap is ignored.
      const idleBackBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.back'));
      (idleBackBtn.props['onPress'] as () => void)();
      (idleBackBtn.props['onPress'] as () => void)();
      expect(onBack).toHaveBeenCalledTimes(1);
    });

    it('enforces synchronous double-tap lock on onOpenMeeting', async () => {
      const uploadedItem = makeQueueItem({ status: 'uploaded', serverMeetingId: MEETING_UUID });
      const fakeCtrl = createFakeController([uploadedItem]);
      const onOpenMeeting = vi.fn();
      const props = makeProps({ controller: fakeCtrl.controller, onOpenMeeting });

      activeDriver = createScreenDriver();
      activeDriver.render(props);
      const tree = await activeDriver.settle();

      const openBtn = requireByLabel(tree, stubComponents.SecondaryButton, t('meetings.record.openMeetingButton'));
      (openBtn.props['onPress'] as () => void)();
      (openBtn.props['onPress'] as () => void)();
      expect(onOpenMeeting).toHaveBeenCalledTimes(1);
      expect(onOpenMeeting).toHaveBeenCalledWith(MEETING_UUID);
    });

    it('verifies meetingRecordingQueueStore.epoch() before firing onRecordingUploaded in ctrl.subscribe', async () => {
      const onRecordingUploaded = vi.fn();
      const queuedItem = makeQueueItem({ id: 'rec-sub', status: 'queued', serverMeetingId: null });
      const uploadedItem = makeQueueItem({ id: 'rec-sub', status: 'uploaded', serverMeetingId: MEETING_UUID });

      // Case A: epoch bumps while subscribed load is in flight -> onRecordingUploaded must NOT fire.
      {
        const loadDeferred = createDeferred<QueuedMeetingRecording[]>();
        const fakeCtrl = createFakeController([queuedItem]);
        let callIdx = 0;
        fakeCtrl.controller.load = vi.fn(() => {
          callIdx += 1;
          if (callIdx === 1) return Promise.resolve([queuedItem]);
          return loadDeferred.promise;
        });

        activeDriver = createScreenDriver();
        activeDriver.render(makeProps({ controller: fakeCtrl.controller, onRecordingUploaded }));
        await activeDriver.settle();

        fakeCtrl.emit();
        runtimeHarness.epoch += 1;
        loadDeferred.resolve([uploadedItem]);
        await activeDriver.settle();

        expect(onRecordingUploaded).not.toHaveBeenCalled();
        activeDriver.unmount();
        activeDriver = null;
      }

      // Case B: same epoch -> onRecordingUploaded fires once on newly uploaded item.
      {
        const fakeCtrl = createFakeController([queuedItem]);
        activeDriver = createScreenDriver();
        activeDriver.render(makeProps({ controller: fakeCtrl.controller, onRecordingUploaded }));
        await activeDriver.settle();

        fakeCtrl.setItems([uploadedItem]);
        fakeCtrl.emit();
        await activeDriver.settle();

        expect(onRecordingUploaded).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('5. Accessible live regions on dynamic banners & mobile guardrails', () => {
    it('sets assertive/alert live regions on danger/error banners and polite on warning/status banners', async () => {
      const failedItem = makeQueueItem({
        id: 'rec-fail',
        status: 'failed',
        retryable: true,
        lastErrorCode: 'NETWORK_ERROR',
        serverMeetingId: null,
      });
      const skippedAgendaItem = makeQueueItem({
        id: 'rec-agenda',
        status: 'uploaded',
        agendaLinkFailed: true,
        serverMeetingId: MEETING_UUID,
      });
      const fakeCtrl = createFakeController([failedItem, skippedAgendaItem]);
      const fakeRecorder = createFakeRecorder();
      fakeRecorder.port.checkAvailability = vi.fn(async () => false);
      queryHarness.states['consent-policy'] = {
        data: undefined,
        isPending: true,
        isError: false,
        dataUpdatedAt: 0,
      };

      activeDriver = createScreenDriver();
      activeDriver.render(
        makeProps({
          isReadOnly: true,
          orgId: null,
          recorderPort: fakeRecorder.port,
          controller: fakeCtrl.controller,
          initialPrefill: { title: 'Họp dự án', agendaId: AGENDA_UUID },
        }),
      );
      let tree = await activeDriver.settle();

      // Offline, unavailable, scope syncing, linked agenda banners use polite live regions.
      for (const expectedText of [
        t('meetings.record.offlineBanner'),
        t('meetings.record.unavailableBanner'),
        t('meetings.record.scopeSyncing'),
        t('meetings.record.linkedAgendaBanner'),
      ]) {
        const matches = findLiveViewsContaining(tree, expectedText);
        expect(matches.length, expectedText).toBeGreaterThan(0);
        expect(matches[0]!.props['accessibilityLiveRegion'], expectedText).toBe('polite');
      }

      // Online with pending policy + queue items loaded: policyLoading & agendaLinkSkipped polite, queue danger error assertive + alert.
      activeDriver.render(
        makeProps({
          isReadOnly: false,
          orgId: ORG_ID_A,
          recorderPort: fakeRecorder.port,
          controller: fakeCtrl.controller,
        }),
      );
      tree = await activeDriver.settle();

      const policyViews = findLiveViewsContaining(tree, t('meetings.record.policyLoading'));
      expect(policyViews.length).toBeGreaterThan(0);
      expect(policyViews[0]!.props['accessibilityLiveRegion']).toBe('polite');

      const agendaSkipViews = findLiveViewsContaining(tree, t('meetings.record.agendaLinkSkipped'));
      expect(agendaSkipViews.length).toBeGreaterThan(0);
      expect(agendaSkipViews[0]!.props['accessibilityLiveRegion']).toBe('polite');

      const queueErrViews = findLiveViewsContaining(tree, t('meetings.record.error.network'));
      expect(queueErrViews.length).toBeGreaterThan(0);
      expect(queueErrViews[0]!.props['accessibilityLiveRegion']).toBe('assertive');
      expect(queueErrViews[0]!.props['accessibilityRole']).toBe('alert');

      // Active recording noteError uses assertive + alert when NOTES_BODY_MAX is exceeded.
      activeDriver.unmount();
      activeDriver = null;

      const activeStore = createActiveRecordingStore();
      const longLine = 'a'.repeat(491);
      const packedNotes = Array.from({ length: 12 }, (_, idx) => ({ elapsedSeconds: idx + 1, text: longLine }));
      activeStore.set(makeActiveMeta({ pendingNotes: packedNotes }));
      const recRecorder = createFakeRecorder({
        state: 'recording',
        durationMs: 30_000,
        canPause: true,
        backgroundEnabled: true,
      });

      activeDriver = createScreenDriver();
      activeDriver.render(makeProps({ recorderPort: recRecorder.port, activeStore }));
      tree = await activeDriver.settle();

      const bookmarkBtn = requireByLabel(
        tree,
        stubComponents.SecondaryButton,
        t('meetings.record.bookmarkButton', { time: '[00:30]' }),
      );
      (bookmarkBtn.props['onPress'] as () => void)();
      tree = activeDriver.flushDirty();

      const limitText = t('meetings.record.notesLimitReached', { max: String(NOTES_BODY_MAX) });
      const noteErrViews = findLiveViewsContaining(tree, limitText);
      expect(noteErrViews.length).toBeGreaterThan(0);
      expect(noteErrViews[0]!.props['accessibilityLiveRegion']).toBe('assertive');
      expect(noteErrViews[0]!.props['accessibilityRole']).toBe('alert');
    });

    it('preserves mobile guardrails (SPDX, zero em dashes, zero kernel-contract, zero coworker chat buttons, >= 48px touch targets)', () => {
      const recordSrc = readFileSync(
        join(MOBILE_ROOT, 'src/screens/meetings/RecordMeetingScreen.tsx'),
        'utf8',
      );
      const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');

      expect(recordSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(recordSrc).not.toContain('\u2014');
      expect(recordSrc).not.toContain(forbiddenContract);
      expect(recordSrc).not.toMatch(/\bconsole\.(?:log|info|debug|warn|error|trace)\b/);
      expect(recordSrc).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/u);
      expect(recordSrc).not.toContain('accessible={true}');
      expect(recordSrc).toContain('minHeight: 48');
      expect(recordSrc).toContain('accessibilityLiveRegion="assertive"');
      expect(recordSrc).toContain('accessibilityRole="alert"');
      expect(recordSrc).toContain('accessibilityLiveRegion="polite"');
    });
  });
});
