// SPDX-License-Identifier: AGPL-3.0-only
// Offline Keychain persistence, crash-recovery rehydration, cross-tenant fail-closed isolation,
// session/epoch wipe, 5+1 live UI controls, filterable timeline + Undo/Remove, and uploader
// notesAppend + post-meeting bookmark seek integration tests (issue #12747, Initiative 4H-3).

import type { LudyClient } from '@ludy/client';
import type { QueryClient } from '@tanstack/react-query';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import { createTranslator, type Locale } from '../src/i18n.ts';
import type { AudioRecorderPort, AudioRecorderStatus, RecordedMeetingAudio } from '../src/platform/audio-recorder.ts';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import { clearCaptureConfigCache } from '../src/screens/capture/uploader.ts';
import {
  createActiveRecordingStore,
  createHeldRecordingStore,
  type ActiveRecordingSessionMeta,
} from '../src/screens/meetings/active-recording.ts';
import {
  LIVE_NOTES_MESSAGES,
  liveNotesText,
} from '../src/screens/meetings/live-notes-model.ts';
import {
  bindLiveNotesSessionWipe,
  createLiveRecordingNotesOfflineStore,
  ensureDefaultLiveNotesSessionWipeBound,
  LIVE_NOTES_CHUNK_MAX_BYTES,
  LIVE_NOTES_MAX_CHUNKS,
  type LiveRecordingNotesScope,
  type PersistedLiveRecordingNotes,
} from '../src/screens/meetings/live-notes-offline-store.ts';
import { extractNoteBookmarks, type MeetingLinkTargets } from '../src/screens/meetings/model.ts';
import {
  MOBILE_MOMENT_TAGS,
  momentTagLabelKey,
  NOTES_APPEND_TEXT_MAX,
  type MeetingConsentPolicy,
} from '../src/screens/meetings/recording-model.ts';
import {
  createMeetingRecordingQueueStore,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from '../src/screens/meetings/recording-queue.ts';
import {
  createMeetingRecordingController,
  type MeetingRecordingController,
} from '../src/screens/meetings/recording-uploader.ts';
import { jsonResponse, memoryStore, nodeCrypto, scriptedFetch, SERVER as UPLOADER_SERVER } from './helpers.ts';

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
}));

const queryHarness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  invalidateQueries: vi.fn(async () => undefined),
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
      data: { projects: [], parties: [] } as MeetingLinkTargets,
      isPending: false,
      isError: false,
      dataUpdatedAt: 1000,
    },
  },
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
  Pressable: stubComponents.Pressable,
  ScrollView: stubComponents.ScrollView,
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

vi.mock('../src/screens/meetings/actions.ts', () => ({
  loadMeetingLinkTargets: vi.fn(async () => ({ projects: [], parties: [] })),
}));

const { RecordMeetingScreen } = await import('../src/screens/meetings/RecordMeetingScreen.tsx');
const { LiveRecordingNotesPanel } = await import('../src/screens/meetings/LiveRecordingNotesPanel.tsx');
type ScreenProps = Parameters<typeof RecordMeetingScreen>[0];

const SERVER = 'https://api.example.test';
const SERVER_B = 'https://other.example.test';
const ORG_ID_A = '11111111-1111-4111-8111-111111111111';
const ORG_ID_B = '22222222-2222-4222-8222-222222222222';
const ORG_SLUG_A = 'org-alpha';
const ORG_SLUG_B = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_ID = '00000000-0000-4000-8000-000000000701';
const FILE_ID = '00000000-0000-4000-8000-000000000801';
const AUDIO_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);

const SCOPE_A: LiveRecordingNotesScope = {
  serverUrl: SERVER,
  orgId: ORG_ID_A,
  userId: USER_A,
};
const SCOPE_B_ORG: LiveRecordingNotesScope = {
  serverUrl: SERVER,
  orgId: ORG_ID_B,
  userId: USER_A,
};
const SCOPE_B_USER: LiveRecordingNotesScope = {
  serverUrl: SERVER,
  orgId: ORG_ID_A,
  userId: USER_B,
};
const SCOPE_B_SERVER: LiveRecordingNotesScope = {
  serverUrl: SERVER_B,
  orgId: ORG_ID_A,
  userId: USER_A,
};

const tVi = createTranslator('vi');
const encoder = new TextEncoder();

function trackedMemoryStore(): { kv: KeyValue; backing: Map<string, string> } {
  const backing = new Map<string, string>();
  const kv: KeyValue = {
    async get(key) {
      return backing.get(key) ?? null;
    },
    async set(key, value) {
      backing.set(key, value);
    },
    async remove(key) {
      backing.delete(key);
    },
  };
  return { kv, backing };
}

function makeAsset(overrides: Partial<RecordedMeetingAudio> = {}): RecordedMeetingAudio {
  return {
    uri: 'file:///var/mobile/meeting-4h3.m4a',
    filename: 'meeting-4h3.m4a',
    mimeType: 'audio/mp4',
    sizeBytes: AUDIO_BYTES.byteLength,
    durationMs: 95_000,
    ...overrides,
  };
}

function makeActiveMeta(overrides: Partial<ActiveRecordingSessionMeta> = {}): ActiveRecordingSessionMeta {
  return {
    serverUrl: SERVER,
    orgId: ORG_ID_A,
    orgSlug: ORG_SLUG_A,
    userId: USER_A,
    title: 'Họp rà soát rủi ro dự án',
    language: 'vi',
    visibility: 'attendees',
    summaryTemplate: 'customer',
    consentMethod: 'told_at_start',
    consentPolicy: 'standard',
    pendingNotes: [],
    startedAtMs: 1_765_000_000_000,
    ...overrides,
  };
}

function createFakeRecorder(initialStatus?: Partial<AudioRecorderStatus>) {
  let status: AudioRecorderStatus = {
    state: 'recording',
    durationMs: 75_200,
    canPause: true,
    backgroundEnabled: true,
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
      const asset = makeAsset({ durationMs: status.durationMs || 75_000 });
      status = { state: 'idle', durationMs: 0, canPause: false, backgroundEnabled: false };
      return { ok: true as const, asset };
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

function createFakeController(): MeetingRecordingController {
  const empty: QueuedMeetingRecording[] = [];
  return {
    load: vi.fn(async () => [...empty]),
    enqueue: vi.fn(async () => ({
      ok: true as const,
      item: {} as QueuedMeetingRecording,
      items: [...empty],
    })),
    drain: vi.fn(async () => ({
      items: [...empty],
      uploadedCount: 0,
      failedCount: 0,
      remainingQueued: 0,
      stoppedReason: 'completed' as const,
    })),
    retryItem: vi.fn(async () => [...empty]),
    retryAllFailed: vi.fn(async () => ({ items: [...empty], retriedCount: 0 })),
    removeItem: vi.fn(async () => [...empty]),
    clearCompleted: vi.fn(async () => [...empty]),
    clearScope: vi.fn(async () => undefined),
    clearAll: vi.fn(async () => undefined),
    isBusy: () => false,
    refresh: vi.fn(),
    subscribe: vi.fn(() => () => undefined),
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
    if (!latestProps) throw new Error('Cannot flush before initial render');
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    if (!latestTree) throw new Error('Missing rendered tree');
    return latestTree;
  }

  async function settle(): Promise<ReactElement<Record<string, unknown>>> {
    for (let round = 0; round < 12; round += 1) {
      for (let tick = 0; tick < 60; tick += 1) {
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
      if (storeRec) storeRec.unsub();
    }
    hookDriver.externalStores = [];
  }

  return { render, flushDirty, settle, unmount };
}

function makeProps(overrides: Partial<ScreenProps> = {}): ScreenProps {
  return {
    serverUrl: SERVER,
    orgId: ORG_ID_A,
    orgSlug: ORG_SLUG_A,
    orgName: 'Acme VN',
    role: 'member',
    userId: USER_A,
    locale: runtimeHarness.locale,
    isReadOnly: false,
    onBack: vi.fn(),
    recorderPort: createFakeRecorder().port,
    controller: createFakeController(),
    activeStore: createActiveRecordingStore(),
    heldStore: createHeldRecordingStore(),
    liveNotesOfflineStore: createLiveRecordingNotesOfflineStore(memoryStore()),
    ...overrides,
  };
}

function fakeBlobPort(files: Record<string, Uint8Array>): ReceiptBlobPort {
  return {
    async readBytes(uri) {
      const data = files[uri];
      if (!data) throw new Error('missing');
      return data;
    },
  };
}

describe('createLiveRecordingNotesOfflineStore chunking, isolation & fail-closed guards (#12747)', () => {
  it('persists chunked UTF-8 <= 1600 bytes per key and round-trips multi-byte Vietnamese & emoji drafts', async () => {
    const { kv, backing } = trackedMemoryStore();
    const store = createLiveRecordingNotesOfflineStore(kv);

    const pendingNotes = Array.from({ length: 12 }, (_, idx) => ({
      elapsedSeconds: (idx + 1) * 15,
      text: `[Rủi ro] Kiểm tra tiến độ giao hàng đợt ${idx + 1} 🚨 với nhà cung cấp Việt Nam ${'ăâđêôơư'.repeat(30)}`,
    }));

    const saved = await store.save(SCOPE_A, {
      startedAtMs: 1_765_000_000_000,
      title: 'Họp triển khai Q4',
      pendingNotes,
      draftText: '- [ ] Xác nhận lịch giao hàng [02:15] ',
      updatedAtMs: 1_765_000_050_000,
    });
    expect(saved).toBe(true);

    // Every single Keychain value written stays <= 1600 UTF-8 bytes and within MAX_CHUNKS.
    const chunkKeys = Array.from(backing.keys()).filter((k) =>
      k.startsWith('ludy.meetings.liveNotes.chunk.v1.'),
    );
    expect(chunkKeys.length).toBeGreaterThan(1);
    expect(chunkKeys.length).toBeLessThanOrEqual(LIVE_NOTES_MAX_CHUNKS);
    for (const [key, value] of backing.entries()) {
      expect(encoder.encode(value).length, `${key} UTF-8 byte length`).toBeLessThanOrEqual(
        LIVE_NOTES_CHUNK_MAX_BYTES,
      );
    }

    const loaded = await store.load(SCOPE_A);
    expect(loaded).not.toBeNull();
    expect(loaded?.startedAtMs).toBe(1_765_000_000_000);
    expect(loaded?.title).toBe('Họp triển khai Q4');
    expect(loaded?.pendingNotes).toHaveLength(12);
    expect(loaded?.draftText).toBe('- [ ] Xác nhận lịch giao hàng [02:15] ');
    expect(loaded?.updatedAtMs).toBe(1_765_000_050_000);
  });

  it('enforces strict (serverUrl, orgId, userId) scoping and rejects corrupt or tampered payloads fail-closed', async () => {
    const { kv, backing } = trackedMemoryStore();
    const store = createLiveRecordingNotesOfflineStore(kv);

    await store.save(SCOPE_A, {
      startedAtMs: 1000,
      title: 'Tài chính nội bộ',
      pendingNotes: [{ elapsedSeconds: 12, text: '[Giá/Chốt] 120 triệu' }],
      draftText: 'Nháp riêng tư',
      updatedAtMs: 2000,
    });

    // Cross-org, cross-user, cross-server, and trailing-slash/case checks.
    expect(await store.load(SCOPE_B_ORG)).toBeNull();
    expect(await store.load(SCOPE_B_USER)).toBeNull();
    expect(await store.load(SCOPE_B_SERVER)).toBeNull();
    expect(
      await store.load({
        serverUrl: `${SERVER.toUpperCase()}/`,
        orgId: ORG_ID_A,
        userId: USER_A.toUpperCase(),
      }),
    ).not.toBeNull();

    // Tampered chunk inner scope fails closed.
    const chunkKey = Array.from(backing.keys()).find((k) =>
      k.startsWith('ludy.meetings.liveNotes.chunk.v1.'),
    );
    expect(chunkKey).toBeDefined();
    backing.set(
      chunkKey!,
      JSON.stringify({
        v: 1,
        serverUrl: SERVER,
        orgId: ORG_ID_B,
        userId: USER_A,
        startedAtMs: 1000,
        title: 'Tampered',
        pendingNotes: [],
        draftText: '',
        updatedAtMs: 2000,
      }),
    );
    expect(await store.load(SCOPE_A)).toBeNull();

    // Corrupt meta JSON fails closed.
    backing.set('ludy.meetings.liveNotes.meta.v1', '{not-json');
    expect(await store.load(SCOPE_A)).toBeNull();

    // Missing chunk fails closed.
    await store.save(SCOPE_A, {
      startedAtMs: 1000,
      title: 'Valid again',
      pendingNotes: [{ elapsedSeconds: 5, text: '[Rủi ro] Thiếu mẫu' }],
      draftText: '',
      updatedAtMs: 3000,
    });
    const newChunkKey = Array.from(backing.keys()).find((k) =>
      k.startsWith('ludy.meetings.liveNotes.chunk.v1.'),
    );
    expect(newChunkKey).toBeDefined();
    backing.delete(newChunkKey!);
    expect(await store.load(SCOPE_A)).toBeNull();

    // Clear wipes all keys completely.
    await store.clear();
    expect(backing.size).toBe(0);
  });

  it('aborts stale epoch/session writes and wipes on sign-out or org/user switch via bindLiveNotesSessionWipe', async () => {
    const { kv, backing } = trackedMemoryStore();
    const store = createLiveRecordingNotesOfflineStore(kv);

    const epochBefore = store.epoch();
    let queueEpoch = 1;
    await store.clear();
    // Stale store epoch rejected.
    expect(
      await store.save(
        SCOPE_A,
        { startedAtMs: 1, title: 'Stale', pendingNotes: [], draftText: '', updatedAtMs: 2 },
        { expectedEpoch: epochBefore },
      ),
    ).toBe(false);
    // Stale queue epoch rejected.
    queueEpoch = 2;
    expect(
      await store.save(
        SCOPE_A,
        { startedAtMs: 1, title: 'StaleQ', pendingNotes: [], draftText: '', updatedAtMs: 2 },
        { expectedQueueEpoch: 1, getQueueEpoch: () => queueEpoch },
      ),
    ).toBe(false);

    // Valid save succeeds, then lock -> offline active for SAME scope preserves notes.
    expect(
      await store.save(SCOPE_A, {
        startedAtMs: 100,
        title: 'Họp offline',
        pendingNotes: [{ elapsedSeconds: 10, text: '[Câu hỏi] Test' }],
        draftText: 'Nháp',
        updatedAtMs: 200,
      }),
    ).toBe(true);

    let sessionState: SessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_SLUG_A };
    let boundUser: string | null = USER_A;
    const listeners = new Set<() => void>();
    const emit = () => {
      for (const l of listeners) l();
    };
    const unsub = bindLiveNotesSessionWipe(
      {
        state: () => sessionState,
        boundUserId: () => boundUser,
        subscribe: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
      },
      store,
    );

    // Lock then unlock readOnly on same org preserves persisted draft.
    sessionState = { status: 'locked', serverUrl: SERVER };
    emit();
    sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_SLUG_A, readOnly: true };
    emit();
    await Promise.resolve();
    expect(await store.load(SCOPE_A)).not.toBeNull();

    // Switching org immediately wipes storage.
    sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_SLUG_B };
    emit();
    await new Promise((r) => setTimeout(r, 0));
    expect(await store.load(SCOPE_A)).toBeNull();
    expect(backing.size).toBe(0);

    // Saving again then signing out wipes storage.
    await store.save(SCOPE_A, {
      startedAtMs: 100,
      title: 'Họp 2',
      pendingNotes: [{ elapsedSeconds: 20, text: '[Rủi ro] Rủi ro' }],
      draftText: '',
      updatedAtMs: 300,
    });
    sessionState = { status: 'signed-out', notice: null };
    emit();
    await new Promise((r) => setTimeout(r, 0));
    expect(await store.load(SCOPE_A)).toBeNull();
    expect(backing.size).toBe(0);
    unsub();
  });
});

describe('LiveRecordingNotesPanel & RecordMeetingScreen offline workflow (#12747)', () => {
  let activeDriver: ReturnType<typeof createScreenDriver> | null = null;

  beforeEach(() => {
    runtimeHarness.epoch = 1;
    runtimeHarness.locale = 'vi';
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER, orgSlug: ORG_SLUG_A };
    runtimeHarness.boundUserId = USER_A;
    runtimeHarness.sessionListeners.clear();
    queryHarness.states['consent-policy'] = {
      data: { policy: 'standard' },
      isPending: false,
      isError: false,
      dataUpdatedAt: 1000,
    };
    queryHarness.qc = {
      invalidateQueries: queryHarness.invalidateQueries,
    } as unknown as QueryClient;
  });

  afterEach(() => {
    if (activeDriver) {
      activeDriver.unmount();
      activeDriver = null;
    }
    clearCaptureConfigCache();
    vi.clearAllMocks();
  });

  it('renders offline pill, 5+1 markers, scratchpad helpers, filterable timeline, and atomic 44px+ Remove/Undo offline', async () => {
    const activeStore = createActiveRecordingStore();
    activeStore.set(makeActiveMeta());
    const offlineStore = createLiveRecordingNotesOfflineStore(memoryStore());
    const fakeRecorder = createFakeRecorder({
      state: 'paused',
      durationMs: 75_200,
      canPause: true,
      backgroundEnabled: true,
    });

    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: fakeRecorder.port,
        activeStore,
        liveNotesOfflineStore: offlineStore,
        isReadOnly: true,
        locale: 'vi',
      }),
    );
    let tree = await activeDriver.settle();

    // Offline sync status pill displays cleanly even when isReadOnly: true (offline / AI off).
    expect(collectText(tree)).toContain(LIVE_NOTES_MESSAGES.vi.offlineStatusPill);

    const pressables = findElementsByType(tree, stubComponents.Pressable);
    // Verify all 4 existing + 2 new live moment marker chips exist with >= 44px targets.
    const riskA11y = liveNotesText('vi', 'tagA11y', { tag: 'Rủi ro', time: '[01:15]' });
    const questionA11y = liveNotesText('vi', 'tagA11y', { tag: 'Câu hỏi', time: '[01:15]' });
    const riskBtn = pressables.find((el) => el.props['accessibilityLabel'] === riskA11y);
    const questionBtn = pressables.find((el) => el.props['accessibilityLabel'] === questionA11y);
    expect(riskBtn).toBeDefined();
    expect(questionBtn).toBeDefined();
    for (const btn of [riskBtn!, questionBtn!]) {
      expect(btn.props['accessibilityRole']).toBe('button');
      const style = btn.props['style'] as Record<string, unknown>;
      expect(style['minHeight']).toBeGreaterThanOrEqual(44);
      expect(style['minWidth']).toBeGreaterThanOrEqual(44);
    }

    // Tap Rủi ro while paused -> freezes timestamp [01:15] and syncs activeStore + offlineStore.
    (riskBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();
    expect(activeStore.get()?.pendingNotes).toEqual([{ elapsedSeconds: 75, text: '[Rủi ro]' }]);
    const persistedAfterRisk = await offlineStore.load(SCOPE_A);
    expect(persistedAfterRisk?.pendingNotes).toEqual([{ elapsedSeconds: 75, text: '[Rủi ro]' }]);

    // Tap ☐ Việc and ⏱ [01:15] helpers -> updates draft cleanly, then tap Câu hỏi -> combines & clears draft.
    const todoBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === liveNotesText('vi', 'helper.todoA11y'),
    );
    const stampBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) =>
        el.props['accessibilityLabel'] === liveNotesText('vi', 'helper.timestampA11y', { time: '[01:15]' }),
    );
    expect(todoBtn).toBeDefined();
    expect(stampBtn).toBeDefined();
    (todoBtn!.props['onPress'] as () => void)();
    tree = activeDriver.flushDirty();
    const noteInput = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(noteInput!.props['value']).toBe('- [ ] ');
    (noteInput!.props['onChangeText'] as (v: string) => void)('Ai phụ trách giao hàng?');
    tree = activeDriver.flushDirty();
    (stampBtn!.props['onPress'] as () => void)();
    tree = activeDriver.flushDirty();
    const updatedInput = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(updatedInput!.props['value']).toBe('Ai phụ trách giao hàng? [01:15] ');

    const liveQuestionBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === questionA11y,
    );
    (liveQuestionBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();

    expect(activeStore.get()?.pendingNotes).toEqual([
      { elapsedSeconds: 75, text: '[Rủi ro]' },
      { elapsedSeconds: 75, text: '[Câu hỏi] Ai phụ trách giao hàng? [01:15]' },
    ]);

    // Filter timeline by Câu hỏi -> shows only the question row while preserving original index 1.
    const questionFilterA11y = liveNotesText('vi', 'filter.a11y', { label: 'Câu hỏi', count: '1' });
    const questionFilterBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === questionFilterA11y,
    );
    expect(questionFilterBtn).toBeDefined();
    expect((questionFilterBtn!.props['style'] as Record<string, unknown>)['minHeight']).toBeGreaterThanOrEqual(44);
    (questionFilterBtn!.props['onPress'] as () => void)();
    tree = activeDriver.flushDirty();
    expect(collectText(tree)).toContain('[01:15] [Câu hỏi] Ai phụ trách giao hàng? [01:15]');
    expect(collectText(tree)).not.toContain('[01:15] [Rủi ro]');

    // Tap 44px+ Xóa on the filtered row -> removes index 1 atomically from activeStore + offlineStore.
    const removeBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) =>
        typeof el.props['accessibilityLabel'] === 'string' &&
        (el.props['accessibilityLabel'] as string).startsWith('Xóa ghi chú [01:15]'),
    );
    expect(removeBtn).toBeDefined();
    expect((removeBtn!.props['style'] as Record<string, unknown>)['minHeight']).toBeGreaterThanOrEqual(44);
    (removeBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();

    expect(activeStore.get()?.pendingNotes).toEqual([{ elapsedSeconds: 75, text: '[Rủi ro]' }]);
    expect((await offlineStore.load(SCOPE_A))?.pendingNotes).toEqual([
      { elapsedSeconds: 75, text: '[Rủi ro]' },
    ]);

    // Tap 44px+ Hoàn tác -> restores index 1 atomically in BOTH activeStore and offlineStore.
    const undoA11y = liveNotesText('vi', 'undoButtonA11y', { time: '[01:15]' });
    const undoBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === undoA11y,
    );
    expect(undoBtn).toBeDefined();
    expect((undoBtn!.props['style'] as Record<string, unknown>)['minHeight']).toBeGreaterThanOrEqual(44);
    (undoBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();

    expect(activeStore.get()?.pendingNotes).toEqual([
      { elapsedSeconds: 75, text: '[Rủi ro]' },
      { elapsedSeconds: 75, text: '[Câu hỏi] Ai phụ trách giao hàng? [01:15]' },
    ]);
    expect((await offlineStore.load(SCOPE_A))?.pendingNotes).toEqual([
      { elapsedSeconds: 75, text: '[Rủi ro]' },
      { elapsedSeconds: 75, text: '[Câu hỏi] Ai phụ trách giao hàng? [01:15]' },
    ]);
  });

  it('rehydrates saved notes & draft on remount for matching scope, rejects cross-tenant, and wipes on Stop + flushes to uploader', async () => {
    const offlineStore = createLiveRecordingNotesOfflineStore(memoryStore());
    await offlineStore.save(SCOPE_A, {
      startedAtMs: 1_765_000_000_000,
      title: 'Họp khôi phục',
      pendingNotes: [
        { elapsedSeconds: 30, text: '[Rủi ro] Thiếu linh kiện' },
        { elapsedSeconds: 60, text: '[Câu hỏi] Chốt ngân sách chưa?' },
      ],
      draftText: '- [ ] Gửi email khách hàng',
      updatedAtMs: 1_765_000_060_000,
    });

    // Cross-tenant mount (Org B) must NEVER rehydrate Org A's notes.
    const foreignActiveStore = createActiveRecordingStore();
    foreignActiveStore.set(
      makeActiveMeta({ orgId: ORG_ID_B, orgSlug: ORG_SLUG_B, pendingNotes: [] }),
    );
    const foreignDriver = createScreenDriver();
    foreignDriver.render(
      makeProps({
        orgId: ORG_ID_B,
        orgSlug: ORG_SLUG_B,
        activeStore: foreignActiveStore,
        liveNotesOfflineStore: offlineStore,
        recorderPort: createFakeRecorder({ state: 'recording', durationMs: 90_000 }).port,
      }),
    );
    await foreignDriver.settle();
    expect(foreignActiveStore.get()?.pendingNotes).toEqual([]);
    foreignDriver.unmount();

    // Matching scope mount rehydrates both pendingNotes and draftText automatically.
    const fakeRecorder = createFakeRecorder({ state: 'recording', durationMs: 95_000 });
    const queueStore = createMeetingRecordingQueueStore(memoryStore());
    const notePayloads: Array<Record<string, unknown>> = [];
    const { fn: fetchFn } = scriptedFetch({
      [`${UPLOADER_SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: false })],
      [`${UPLOADER_SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });
    const realController = createMeetingRecordingController({
      store: queueStore,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_ID }),
            notesAppend: async (input: Record<string, unknown>) => {
              notePayloads.push(input);
              return { meetingId: MEETING_ID, saved: true as const, updatedAt: '2026-12-25T05:00:00.000Z' };
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-4h3.m4a': AUDIO_BYTES }),
      deleteLocalFile: async () => undefined,
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_765_000_100_000,
    });

    const uploadScope: LiveRecordingNotesScope = {
      serverUrl: UPLOADER_SERVER,
      orgId: ORG_ID_A,
      userId: USER_A,
    };
    await offlineStore.save(uploadScope, {
      startedAtMs: 1_765_000_000_000,
      title: 'Họp khôi phục',
      pendingNotes: [
        { elapsedSeconds: 30, text: '[Rủi ro] Thiếu linh kiện' },
        { elapsedSeconds: 60, text: '[Câu hỏi] Chốt ngân sách chưa?' },
      ],
      draftText: '- [ ] Gửi email khách hàng',
      updatedAtMs: 1_765_000_060_000,
    });

    const uploadActiveStore = createActiveRecordingStore();
    uploadActiveStore.set(makeActiveMeta({ serverUrl: UPLOADER_SERVER, pendingNotes: [] }));
    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        serverUrl: UPLOADER_SERVER,
        activeStore: uploadActiveStore,
        liveNotesOfflineStore: offlineStore,
        recorderPort: fakeRecorder.port,
        controller: realController,
        isReadOnly: true,
      }),
    );
    let tree = await activeDriver.settle();

    expect(uploadActiveStore.get()?.pendingNotes).toEqual([
      { elapsedSeconds: 30, text: '[Rủi ro] Thiếu linh kiện' },
      { elapsedSeconds: 60, text: '[Câu hỏi] Chốt ngân sách chưa?' },
    ]);
    const restoredInput = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(restoredInput?.props['value']).toBe('- [ ] Gửi email khách hàng');

    // Stop & Save flushes draft + enqueues + wipes offline store + drains to notesAppend.
    const stopBtn = findElementsByType(tree, stubComponents.PrimaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.stopButton'),
    );
    expect(stopBtn).toBeDefined();
    (stopBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();

    expect(await offlineStore.load(uploadScope)).toBeNull();

    const queueScope: MeetingRecordingScope = {
      serverUrl: UPLOADER_SERVER,
      orgId: ORG_ID_A,
      orgSlug: ORG_SLUG_A,
      userId: USER_A,
    };
    await realController.drain(queueScope);
    expect(notePayloads).toEqual([
      { meetingId: MEETING_ID, elapsedSeconds: 30, text: '[Rủi ro] Thiếu linh kiện' },
      { meetingId: MEETING_ID, elapsedSeconds: 60, text: '[Câu hỏi] Chốt ngân sách chưa?' },
      { meetingId: MEETING_ID, elapsedSeconds: 95, text: '- [ ] Gửi email khách hàng' },
    ]);

    // Verify extractNoteBookmarks turns every flushed line into a tappable seek bookmark.
    const flushedBody = notePayloads
      .map((p) => {
        const sec = p['elapsedSeconds'] as number;
        const mm = String(Math.floor(sec / 60)).padStart(2, '0');
        const ss = String(sec % 60).padStart(2, '0');
        return `[${mm}:${ss}] ${String(p['text'])}`;
      })
      .join('\n');
    const bookmarks = extractNoteBookmarks(flushedBody);
    expect(bookmarks.map((b) => ({ label: b.label, seconds: b.seconds }))).toEqual([
      { label: '[00:30]', seconds: 30 },
      { label: '[01:00]', seconds: 60 },
      { label: '[01:35]', seconds: 95 },
    ]);
  });

  it('renders LiveRecordingNotesPanel standalone with EN locale and full a11y/touch-target parity', () => {
    const tree = LiveRecordingNotesPanel({
      locale: 'en',
      notesHeading: 'Quick notes',
      currentTimestamp: '[02:10]',
      pendingNotes: [
        { elapsedSeconds: 130, text: '[Risk] Vendor delay' },
        { elapsedSeconds: 140, text: '[Question] Who approves discount?' },
      ],
      noteDraft: '',
      sanitizedDraftLength: 0,
      momentTagLabel: (tag) => tag,
      momentTagA11y: (tagLabel, time) => `${tagLabel} ${time}`,
      bookmarkButtonLabel: 'Bookmark [02:10]',
      bookmarkButtonA11y: 'Bookmark [02:10]',
      quickNoteLabel: 'Quick note',
      quickNotePlaceholder: 'Type note',
      addNoteButtonLabel: 'Add note',
      notesCounterText: '2 notes',
      momentFeedback: null,
      noteError: null,
      rehydratedFromOffline: true,
      activeFilter: 'all',
      lastRemovedNote: null,
      controlsDisabled: false,
      bookmarkDisabled: false,
      onAddMomentBookmark: vi.fn(),
      onAddExtraMomentBookmark: vi.fn(),
      onAddBookmark: vi.fn(),
      onApplyDraftHelper: vi.fn(),
      onChangeNoteDraft: vi.fn(),
      onAddQuickNote: vi.fn(),
      onChangeFilter: vi.fn(),
      onRemoveNoteAt: vi.fn(),
      onUndoRemoveNote: vi.fn(),
    });

    const texts = collectText(tree);
    expect(texts).toContain(LIVE_NOTES_MESSAGES.en.offlineStatusPill);
    expect(texts).toContain(LIVE_NOTES_MESSAGES.en.rehydratedNotice);
    expect(texts).toContain('[02:10] [Risk] Vendor delay');
    expect(texts).toContain('[02:20] [Question] Who approves discount?');
    expect(MOBILE_MOMENT_TAGS).toHaveLength(4);
    expect(NOTES_APPEND_TEXT_MAX).toBe(500);
    expect(momentTagLabelKey('pricing')).toBe('meetings.record.momentTag.pricing');
  });

  it('keeps Keychain sign-out wipe bound once per session source even after screen unmount and canonicalizes scope', async () => {
    const store = createLiveRecordingNotesOfflineStore(memoryStore());
    const scope: LiveRecordingNotesScope = {
      serverUrl: `${SERVER}/`,
      orgId: ORG_ID_A,
      userId: USER_A,
    };
    await store.save(scope, {
      startedAtMs: 1_700_000_010_000,
      title: 'Persistent wipe check',
      pendingNotes: [{ elapsedSeconds: 10, text: '[Rủi ro] Cần xóa khi đăng xuất' }],
      draftText: 'Nháp',
      updatedAtMs: 1_700_000_010_500,
    });

    let state: SessionState = { status: 'active', serverUrl: `${SERVER}/`, orgSlug: ORG_SLUG_A };
    let boundUser: string | null = USER_A.toUpperCase();
    const listeners = new Set<() => void>();
    const sessionSource = {
      state: () => state,
      boundUserId: () => boundUser,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
    };
    const emit = () => {
      for (const fn of listeners) fn();
    };

    expect(ensureDefaultLiveNotesSessionWipeBound(sessionSource, store)).toBe(true);
    expect(ensureDefaultLiveNotesSessionWipeBound(sessionSource, store)).toBe(false);

    // Same server without trailing slash and lowercase userId must NOT spuriously wipe.
    state = { status: 'active', serverUrl: SERVER, orgSlug: ORG_SLUG_A };
    boundUser = USER_A.toLowerCase();
    emit();
    await Promise.resolve();
    expect(await store.load(scope)).not.toBeNull();

    // Sign-out from another screen after unmount still wipes Keychain immediately.
    state = { status: 'signed-out', notice: null };
    boundUser = null;
    emit();
    await Promise.resolve();
    expect(await store.load(scope)).toBeNull();
  });

  it('completes crash-recovery rehydration once policyQuery resolves from pending to standard', async () => {
    const offlineStore = createLiveRecordingNotesOfflineStore(memoryStore());
    const scope: LiveRecordingNotesScope = { serverUrl: SERVER, orgId: ORG_ID_A, userId: USER_A };
    await offlineStore.save(scope, {
      startedAtMs: 1_700_000_020_000,
      title: 'Crash recovery meeting',
      pendingNotes: [{ elapsedSeconds: 45, text: '[Quyết định] Chốt phương án A' }],
      draftText: 'Nháp sau crash',
      updatedAtMs: 1_700_000_020_500,
    });

    queryHarness.states['consent-policy'] = {
      data: undefined,
      isPending: true,
      isError: false,
      dataUpdatedAt: 0,
    };

    const activeStore = createActiveRecordingStore();
    const heldStore = createHeldRecordingStore();
    const recorder = createFakeRecorder({
      state: 'recording',
      durationMs: 45_000,
      canPause: true,
      backgroundEnabled: true,
    });
    const screenProps = makeProps({
      recorderPort: recorder.port,
      activeStore,
      heldStore,
      liveNotesOfflineStore: offlineStore,
      isReadOnly: false,
      locale: 'vi',
    });

    activeDriver = createScreenDriver();
    activeDriver.render(screenProps);
    await activeDriver.settle();
    // Policy still pending -> strict fail-closed, crash recovery has not restored yet.
    expect(activeStore.get()).toBeNull();

    // Policy resolves to standard -> crash recovery runs and restores active recording + notes + draft.
    queryHarness.states['consent-policy'] = {
      data: { policy: 'standard' },
      isPending: false,
      isError: false,
      dataUpdatedAt: 100,
    };
    activeDriver.render(screenProps);
    const tree = await activeDriver.settle();
    expect(activeStore.get()?.title).toBe('Crash recovery meeting');
    expect(activeStore.get()?.pendingNotes).toEqual([
      { elapsedSeconds: 45, text: '[Quyết định] Chốt phương án A' },
    ]);
    const input = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(input?.props['value']).toBe('Nháp sau crash');
  });

  it('does not resurrect a deleted note when an in-flight rehydration load finishes after deletion', async () => {
    const loadGate: {
      resolve:
        | ((
            value: {
              startedAtMs: number;
              title: string;
              pendingNotes: { elapsedSeconds: number; text: string }[];
              draftText: string;
              updatedAtMs: number;
            } | null,
          ) => void)
        | null;
    } = { resolve: null };
    const delayedOfflineStore: ReturnType<typeof createLiveRecordingNotesOfflineStore> = {
      epoch: () => 0,
      load: vi.fn(
        () =>
          new Promise<PersistedLiveRecordingNotes | null>((resolve) => {
            loadGate.resolve = resolve;
          }),
      ),
      save: vi.fn(async () => true),
      clearScope: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    };

    const activeStore = createActiveRecordingStore();
    activeStore.set(
      makeActiveMeta({
        title: 'Race check meeting',
        startedAtMs: 1_700_000_030_000,
        pendingNotes: [{ elapsedSeconds: 12, text: '[Rủi ro] Cần xóa ngay' }],
      }),
    );

    const recorder = createFakeRecorder({
      state: 'recording',
      durationMs: 12_000,
      canPause: true,
      backgroundEnabled: true,
    });

    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: recorder.port,
        activeStore,
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: delayedOfflineStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    let tree = await activeDriver.settle();

    // Delete the note while offlineStore.load() is still in flight.
    const removeBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) =>
        el.props['accessibilityLabel'] ===
        liveNotesText('vi', 'removeButtonA11y', {
          time: '[00:12]',
          summary: '[Rủi ro] Cần xóa ngay',
        }),
    );
    expect(removeBtn).toBeDefined();
    (removeBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();
    expect(activeStore.get()?.pendingNotes).toEqual([]);

    // Now the stale load() resolves with the pre-deletion note and an unhydrated draft.
    // The deleted note must NOT be resurrected, while the untouched draft is still restored safely.
    expect(loadGate.resolve).not.toBeNull();
    loadGate.resolve!({
      startedAtMs: 1_700_000_030_000,
      title: 'Race check meeting',
      pendingNotes: [{ elapsedSeconds: 12, text: '[Rủi ro] Cần xóa ngay' }],
      draftText: 'Nháp cũ',
      updatedAtMs: 1_700_000_030_100,
    });
    tree = await activeDriver.settle();
    expect(activeStore.get()?.pendingNotes).toEqual([]);
    const input = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(input?.props['value']).toBe('Nháp cũ');
  });

  it('does not self-cancel rehydration when recorder.getStatus flips isActiveRecording before load() settles', async () => {
    const loadGate: {
      resolve:
        | ((
            value: {
              startedAtMs: number;
              title: string;
              pendingNotes: { elapsedSeconds: number; text: string }[];
              draftText: string;
              updatedAtMs: number;
            } | null,
          ) => void)
        | null;
    } = { resolve: null };
    const delayedOfflineStore: ReturnType<typeof createLiveRecordingNotesOfflineStore> = {
      epoch: () => 0,
      load: vi.fn(
        () =>
          new Promise<PersistedLiveRecordingNotes | null>((resolve) => {
            loadGate.resolve = resolve;
          }),
      ),
      save: vi.fn(async () => true),
      clearScope: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    };

    const activeStore = createActiveRecordingStore();
    activeStore.set(
      makeActiveMeta({
        title: 'Auto-lock remount test',
        startedAtMs: 1_700_000_040_000,
        pendingNotes: [],
      }),
    );

    const recorder = createFakeRecorder({
      state: 'recording',
      durationMs: 32_000,
      canPause: true,
      backgroundEnabled: true,
    });

    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: recorder.port,
        activeStore,
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: delayedOfflineStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    // recorder.getStatus() settles immediately (flipping idle -> recording), while load() is still pending.
    await activeDriver.settle();
    expect(delayedOfflineStore.load).toHaveBeenCalledTimes(1);
    expect(loadGate.resolve).not.toBeNull();

    // Now load() finishes AFTER the isActiveRecording re-render and must still restore notes & draft.
    loadGate.resolve!({
      startedAtMs: 1_700_000_040_000,
      title: 'Auto-lock remount test',
      pendingNotes: [{ elapsedSeconds: 32, text: '[Rủi ro] Không mất sau khóa màn hình' }],
      draftText: 'Bản nháp trước khi khóa máy',
      updatedAtMs: 1_700_000_040_500,
    });
    const tree = await activeDriver.settle();
    expect(activeStore.get()?.pendingNotes).toEqual([
      { elapsedSeconds: 32, text: '[Rủi ro] Không mất sau khóa màn hình' },
    ]);
    const input = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(input?.props['value']).toBe('Bản nháp trước khi khóa máy');
  });

  it('surfaces cold-crash recovery when recorder restarts idle, restores full metadata, and protects Keychain until restored or discarded', async () => {
    const offlineStore = createLiveRecordingNotesOfflineStore(memoryStore());
    const projectId = '00000000-0000-4000-8000-000000000771';
    const partyId = '00000000-0000-4000-8000-000000000772';
    const agendaId = '00000000-0000-4000-8000-000000000773';
    await offlineStore.save(SCOPE_A, {
      startedAtMs: 1_700_000_050_000,
      title: 'Họp khách hàng bị ngắt đột ngột',
      pendingNotes: [{ elapsedSeconds: 50, text: '[Giá/Chốt] Đề xuất giảm 5%' }],
      draftText: 'Cần xác nhận hợp đồng',
      updatedAtMs: 1_700_000_050_500,
      language: 'en',
      visibility: 'org',
      summaryTemplate: 'customer',
      consentMethod: 'in_writing',
      consentPolicy: 'standard',
      projectId,
      partyId,
      agendaId,
    });

    const activeStore = createActiveRecordingStore();
    const recorder = createFakeRecorder({
      state: 'idle',
      durationMs: 0,
      canPause: false,
      backgroundEnabled: false,
    });

    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: recorder.port,
        activeStore,
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: offlineStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    let tree = await activeDriver.settle();

    // Recovery banner is shown and Start button is blocked until Restore or Discard is chosen.
    expect(collectText(tree)).toContain(liveNotesText('vi', 'recovery.heading'));
    const startBtnBefore = findElementsByType(tree, stubComponents.PrimaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.startButton'),
    );
    expect(startBtnBefore?.props['disabled']).toBe(true);

    // Choose Restore -> prefills title/metadata and carries notes + draft into the next recording.
    const restoreBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) =>
        el.props['accessibilityLabel'] ===
        liveNotesText('vi', 'recovery.restoreButtonA11y', { count: '1' }),
    );
    expect(restoreBtn).toBeDefined();
    (restoreBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();
    expect(collectText(tree)).toContain(liveNotesText('vi', 'recovery.attachedNotice'));

    const startBtnAfter = findElementsByType(tree, stubComponents.PrimaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.startButton'),
    );
    expect(startBtnAfter?.props['disabled']).toBe(false);
    (startBtnAfter!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();

    const started = activeStore.get();
    expect(started?.title).toBe('Họp khách hàng bị ngắt đột ngột');
    expect(started?.language).toBe('en');
    expect(started?.visibility).toBe('org');
    expect(started?.summaryTemplate).toBe('customer');
    expect(started?.projectId).toBe(projectId);
    expect(started?.partyId).toBe(partyId);
    expect(started?.agendaId).toBe(agendaId);
    expect(started?.pendingNotes).toEqual([{ elapsedSeconds: 50, text: '[Giá/Chốt] Đề xuất giảm 5%' }]);
    const input = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(input?.props['value']).toBe('Cần xác nhận hợp đồng');

    // Also verify Discard wipes persisted crash notes cleanly on a fresh cold mount.
    activeDriver.unmount();
    activeDriver = null;
    const discardStore = createLiveRecordingNotesOfflineStore(memoryStore());
    await discardStore.save(SCOPE_A, {
      startedAtMs: 1_700_000_060_000,
      title: 'Discardable crash',
      pendingNotes: [{ elapsedSeconds: 15, text: '[Rủi ro] Bỏ qua' }],
      draftText: '',
      updatedAtMs: 1_700_000_060_100,
    });
    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: createFakeRecorder({
          state: 'idle',
          durationMs: 0,
          canPause: false,
          backgroundEnabled: false,
        }).port,
        activeStore: createActiveRecordingStore(),
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: discardStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    tree = await activeDriver.settle();
    const discardBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === liveNotesText('vi', 'recovery.discardButtonA11y'),
    );
    expect(discardBtn).toBeDefined();
    (discardBtn!.props['onPress'] as () => void)();
    await activeDriver.settle();
    expect(await discardStore.load(SCOPE_A)).toBeNull();
  });

  it('wipes Keychain on cold-launch loading -> locked -> signed-out transition and flushes pending draft on unmount', async () => {
    const store = createLiveRecordingNotesOfflineStore(memoryStore());
    await store.save(SCOPE_A, {
      startedAtMs: 1_700_000_070_000,
      title: 'Cold locked sign-out check',
      pendingNotes: [{ elapsedSeconds: 5, text: '[Câu hỏi] Test' }],
      draftText: 'Nháp nhạy cảm',
      updatedAtMs: 1_700_000_070_100,
    });

    let state: SessionState = { status: 'loading' };
    const listeners = new Set<() => void>();
    const coldSession = {
      state: () => state,
      boundUserId: () => null as string | null,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
    };
    const emit = () => {
      for (const fn of listeners) fn();
    };

    expect(ensureDefaultLiveNotesSessionWipeBound(coldSession, store)).toBe(true);
    state = { status: 'locked', serverUrl: SERVER };
    emit();
    await Promise.resolve();
    expect(await store.load(SCOPE_A)).not.toBeNull();

    state = { status: 'signed-out', notice: null };
    emit();
    await Promise.resolve();
    expect(await store.load(SCOPE_A)).toBeNull();

    // Unmount within 250ms debounce window flushes the latest typed draft immediately.
    const flushStore = createLiveRecordingNotesOfflineStore(memoryStore());
    const activeStore = createActiveRecordingStore();
    activeStore.set(makeActiveMeta({ startedAtMs: 1_700_000_080_000 }));
    const recorder = createFakeRecorder({
      state: 'recording',
      durationMs: 10_000,
      canPause: true,
      backgroundEnabled: true,
    });
    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: recorder.port,
        activeStore,
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: flushStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    const tree = await activeDriver.settle();
    const input = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(input).toBeDefined();
    (input!.props['onChangeText'] as (v: string) => void)('Lưu ngay khi unmount');
    activeDriver.flushDirty();

    // Unmount immediately before the 250ms debounce timer fires.
    activeDriver.unmount();
    activeDriver = null;
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    const persistedOnUnmount = await flushStore.load(SCOPE_A);
    expect(persistedOnUnmount?.draftText).toBe('Lưu ngay khi unmount');
  });

  it('preserves Keychain notes on failed stop, orphaned recorder idle, and held recording until saved', async () => {
    // 1) Failed stop (ok: false) persists latest draft and surfaces Restore/Discard recovery card.
    const failedStopStore = createLiveRecordingNotesOfflineStore(memoryStore());
    const activeStore1 = createActiveRecordingStore();
    activeStore1.set(
      makeActiveMeta({
        title: 'Failed stop meeting',
        pendingNotes: [{ elapsedSeconds: 20, text: '[Rủi ro] Giữ lại khi dừng lỗi' }],
      }),
    );
    const failRecorder = createFakeRecorder({
      state: 'recording',
      durationMs: 20_000,
      canPause: true,
      backgroundEnabled: true,
    });
    failRecorder.port.stop = vi.fn(async () => ({ ok: false as const, reason: 'error' as const }));

    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: failRecorder.port,
        activeStore: activeStore1,
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: failedStopStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    let tree = await activeDriver.settle();
    const input1 = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    (input1!.props['onChangeText'] as (v: string) => void)('Nháp cuối trước khi stop lỗi');
    tree = activeDriver.flushDirty();

    const stopBtn1 = findElementsByType(tree, stubComponents.PrimaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.stopButton'),
    );
    (stopBtn1!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();

    const afterFail = await failedStopStore.load(SCOPE_A);
    expect(afterFail?.pendingNotes).toEqual([{ elapsedSeconds: 20, text: '[Rủi ro] Giữ lại khi dừng lỗi' }]);
    expect(afterFail?.draftText).toBe('Nháp cuối trước khi stop lỗi');
    expect(collectText(tree)).toContain(liveNotesText('vi', 'recovery.heading'));

    // 2) Recorder goes idle unexpectedly (orphan) -> persists latest draft without wiping Keychain.
    activeDriver.unmount();
    activeDriver = null;
    const orphanStore = createLiveRecordingNotesOfflineStore(memoryStore());
    const activeStore2 = createActiveRecordingStore();
    activeStore2.set(
      makeActiveMeta({
        title: 'Orphaned recorder meeting',
        pendingNotes: [{ elapsedSeconds: 35, text: '[Câu hỏi] Recorder tự ngắt' }],
      }),
    );
    const orphanRecorder = createFakeRecorder({
      state: 'idle',
      durationMs: 0,
      canPause: false,
      backgroundEnabled: false,
    });
    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: orphanRecorder.port,
        activeStore: activeStore2,
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: orphanStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    tree = await activeDriver.settle();
    expect(activeStore2.get()).toBeNull();
    const afterOrphan = await orphanStore.load(SCOPE_A);
    expect(afterOrphan?.pendingNotes).toEqual([{ elapsedSeconds: 35, text: '[Câu hỏi] Recorder tự ngắt' }]);
    expect(collectText(tree)).toContain(liveNotesText('vi', 'recovery.heading'));

    // 3) Held recording (queue_full) keeps Keychain intact until handleSaveHeld succeeds.
    activeDriver.unmount();
    activeDriver = null;
    const heldOfflineStore = createLiveRecordingNotesOfflineStore(memoryStore());
    const activeStore3 = createActiveRecordingStore();
    const heldStore3 = createHeldRecordingStore();
    activeStore3.set(
      makeActiveMeta({
        title: 'Held queue meeting',
        pendingNotes: [{ elapsedSeconds: 40, text: '[Giá/Chốt] Giữ khi hàng đợi đầy' }],
      }),
    );
    const holdRecorder = createFakeRecorder({
      state: 'recording',
      durationMs: 40_000,
      canPause: true,
      backgroundEnabled: true,
    });
    const holdCtrl = createFakeController();
    let enqueueCalls = 0;
    holdCtrl.enqueue = vi.fn(async () => {
      enqueueCalls += 1;
      if (enqueueCalls === 1) {
        return { ok: false as const, reason: 'queue_full' as const, items: [] };
      }
      return { ok: true as const, item: {} as QueuedMeetingRecording, items: [] };
    });

    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: holdRecorder.port,
        controller: holdCtrl,
        activeStore: activeStore3,
        heldStore: heldStore3,
        liveNotesOfflineStore: heldOfflineStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    tree = await activeDriver.settle();
    const stopBtn3 = findElementsByType(tree, stubComponents.PrimaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.stopButton'),
    );
    (stopBtn3!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();

    expect(heldStore3.get()).not.toBeNull();
    // Keychain copy is still preserved while the recording is held.
    const whileHeld = await heldOfflineStore.load(SCOPE_A);
    expect(whileHeld?.pendingNotes).toEqual([{ elapsedSeconds: 40, text: '[Giá/Chốt] Giữ khi hàng đợi đầy' }]);

    // Saving the held recording succeeds -> now wipes Keychain, hides recovery card, and re-enables Start.
    const saveHeldBtn = findElementsByType(tree, stubComponents.PrimaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.held.saveButton'),
    );
    expect(saveHeldBtn).toBeDefined();
    (saveHeldBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();
    expect(heldStore3.get()).toBeNull();
    expect(await heldOfflineStore.load(SCOPE_A)).toBeNull();
    expect(collectText(tree)).not.toContain(liveNotesText('vi', 'recovery.heading'));

    const titleAfterSave = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.meetingTitleLabel'),
    );
    (titleAfterSave!.props['onChangeText'] as (v: string) => void)('Cuộc họp mới sau held');
    tree = activeDriver.flushDirty();
    const startAfterHeldSave = findElementsByType(tree, stubComponents.PrimaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.startButton'),
    );
    expect(startAfterHeldSave?.props['disabled']).toBe(false);

    // 4) Held discard also clears stale recovery card and re-enables Start cleanly.
    activeDriver.unmount();
    activeDriver = null;
    const heldDiscardOfflineStore = createLiveRecordingNotesOfflineStore(memoryStore());
    await heldDiscardOfflineStore.save(SCOPE_A, {
      startedAtMs: 1_700_000_088_000,
      title: 'Held discard meeting',
      pendingNotes: [{ elapsedSeconds: 12, text: '[Rủi ro] Sẽ hủy held' }],
      draftText: 'Nháp held',
      updatedAtMs: 1_700_000_088_100,
    });
    const heldStore4 = createHeldRecordingStore();
    heldStore4.set({
      meta: makeActiveMeta({
        title: 'Held discard meeting',
        startedAtMs: 1_700_000_088_000,
        pendingNotes: [{ elapsedSeconds: 12, text: '[Rủi ro] Sẽ hủy held' }],
      }),
      asset: makeAsset(),
      reason: 'queue_full',
    });
    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: createFakeRecorder({
          state: 'idle',
          durationMs: 0,
          canPause: false,
          backgroundEnabled: false,
        }).port,
        activeStore: createActiveRecordingStore(),
        heldStore: heldStore4,
        liveNotesOfflineStore: heldDiscardOfflineStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    tree = await activeDriver.settle();
    const discardHeldBtn1 = findElementsByType(tree, stubComponents.SecondaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.held.discardButton'),
    );
    expect(discardHeldBtn1).toBeDefined();
    // First tap enters confirm state, second tap discards held recording + wipes Keychain.
    (discardHeldBtn1!.props['onPress'] as () => void)();
    tree = activeDriver.flushDirty();
    const discardHeldBtn2 = findElementsByType(tree, stubComponents.SecondaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.held.discardButton'),
    );
    (discardHeldBtn2!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();
    expect(heldStore4.get()).toBeNull();
    expect(await heldDiscardOfflineStore.load(SCOPE_A)).toBeNull();
    expect(collectText(tree)).not.toContain(liveNotesText('vi', 'recovery.heading'));

    const titleAfterDiscard = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.meetingTitleLabel'),
    );
    (titleAfterDiscard!.props['onChangeText'] as (v: string) => void)('Cuộc họp mới sau discard');
    tree = activeDriver.flushDirty();
    const startAfterHeldDiscard = findElementsByType(tree, stubComponents.PrimaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.startButton'),
    );
    expect(startAfterHeldDiscard?.props['disabled']).toBe(false);
  });

  it('blocks early Start tap during pending/failing Keychain load, supports retry, and surfaces save failure in offline pill', async () => {
    // 1) Delayed load() + early Start tap with prefilled title cannot overwrite persisted crash notes.
    const loadResolvers: Array<
      (
        value: {
          startedAtMs: number;
          title: string;
          pendingNotes: { elapsedSeconds: number; text: string }[];
          draftText: string;
          updatedAtMs: number;
        } | null,
      ) => void
    > = [];
    const persistedCrash = {
      startedAtMs: 1_700_000_090_000,
      title: 'Crashed session notes',
      pendingNotes: [{ elapsedSeconds: 18, text: '[Quyết định] Không được ghi đè' }],
      draftText: 'Nháp quan trọng',
      updatedAtMs: 1_700_000_090_500,
    };
    const delayedStore: ReturnType<typeof createLiveRecordingNotesOfflineStore> = {
      epoch: () => 0,
      load: vi.fn(
        () =>
          new Promise<PersistedLiveRecordingNotes | null>((resolve) => {
            loadResolvers.push(resolve);
          }),
      ),
      save: vi.fn(async () => false),
      clearScope: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    };
    const startSpyRecorder = createFakeRecorder({
      state: 'idle',
      durationMs: 0,
      canPause: false,
      backgroundEnabled: false,
    });
    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        initialPrefill: { title: 'Prefilled agenda meeting', agendaId: null },
        recorderPort: startSpyRecorder.port,
        activeStore: createActiveRecordingStore(),
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: delayedStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    let tree = await activeDriver.settle();

    // Start button is disabled while Keychain load is pending.
    const startBtnPending = findElementsByType(tree, stubComponents.PrimaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.startButton'),
    );
    expect(startBtnPending?.props['disabled']).toBe(true);

    // Even if onPress is invoked early while load() is pending, it awaits load and refuses to start/overwrite.
    (startBtnPending!.props['onPress'] as () => void)();
    while (loadResolvers.length > 0) {
      loadResolvers.shift()!(persistedCrash);
    }
    tree = await activeDriver.settle();
    expect(startSpyRecorder.port.start).not.toHaveBeenCalled();
    expect(delayedStore.save).not.toHaveBeenCalled();
    expect(collectText(tree)).toContain(liveNotesText('vi', 'recovery.heading'));

    // 2) Keychain read error rejects load(), blocks Start, shows error + Retry button, and recovers on retry.
    activeDriver.unmount();
    activeDriver = null;
    let shouldFailRead = true;
    const flakyKvBacking = new Map<string, string>();
    const flakyKv: KeyValue = {
      async get(key) {
        if (shouldFailRead) throw new Error('keychain locked');
        return flakyKvBacking.get(key) ?? null;
      },
      async set(key, value) {
        flakyKvBacking.set(key, value);
      },
      async remove(key) {
        flakyKvBacking.delete(key);
      },
    };
    const flakyStore = createLiveRecordingNotesOfflineStore(flakyKv);
    shouldFailRead = false;
    await flakyStore.save(SCOPE_A, persistedCrash);
    shouldFailRead = true;

    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        initialPrefill: { title: 'Prefilled agenda meeting', agendaId: null },
        recorderPort: createFakeRecorder({
          state: 'idle',
          durationMs: 0,
          canPause: false,
          backgroundEnabled: false,
        }).port,
        activeStore: createActiveRecordingStore(),
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: flakyStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    tree = await activeDriver.settle();
    expect(collectText(tree)).toContain(liveNotesText('vi', 'recovery.loadError'));
    const retryBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === liveNotesText('vi', 'recovery.retryButtonA11y'),
    );
    expect(retryBtn).toBeDefined();

    // Retry once Keychain is readable again -> surfaces recovery card.
    shouldFailRead = false;
    (retryBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();
    expect(collectText(tree)).toContain(liveNotesText('vi', 'recovery.heading'));

    // 3) Keychain write failure (save() returns false) flips offline status pill to error state.
    activeDriver.unmount();
    activeDriver = null;
    const failingSaveStore: ReturnType<typeof createLiveRecordingNotesOfflineStore> = {
      epoch: () => 0,
      load: vi.fn(async () => null),
      save: vi.fn(async () => false),
      clearScope: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    };
    const activeStoreErr = createActiveRecordingStore();
    activeStoreErr.set(makeActiveMeta());
    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: createFakeRecorder({
          state: 'recording',
          durationMs: 15_000,
          canPause: true,
          backgroundEnabled: true,
        }).port,
        activeStore: activeStoreErr,
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: failingSaveStore,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    tree = await activeDriver.settle();
    const riskBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === liveNotesText('vi', 'tagA11y', { tag: 'Rủi ro', time: '[00:15]' }),
    );
    (riskBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();
    expect(collectText(tree)).toContain(liveNotesText('vi', 'offlineStatusError'));
  });

  it('keeps META_KEY/CLEANUP_KEY intact when Keychain read or chunk remove fails during wipe and retries cleanup on next launch', async () => {
    const backing = new Map<string, string>();
    let failMetaGet = false;
    let failChunkRemove = false;
    const kv: KeyValue = {
      async get(key) {
        if (failMetaGet && key.includes('.meta.')) throw new Error('read failed');
        return backing.get(key) ?? null;
      },
      async set(key, value) {
        backing.set(key, value);
      },
      async remove(key) {
        if (failChunkRemove && key.includes('.chunk.')) throw new Error('chunk remove failed');
        backing.delete(key);
      },
    };
    const store = createLiveRecordingNotesOfflineStore(kv);
    await store.save(SCOPE_A, {
      startedAtMs: 1_700_000_095_000,
      title: 'Cleanup durability check',
      pendingNotes: [{ elapsedSeconds: 10, text: '[Rủi ro] Không bỏ sót chunk' }],
      draftText: 'Nháp',
      updatedAtMs: 1_700_000_095_100,
    });

    // If META_KEY read throws during wipe, META_KEY stays intact AND a tombstone records the pending wipe.
    failMetaGet = true;
    await store.clear();
    expect(Array.from(backing.keys()).some((k) => k.includes('.meta.'))).toBe(true);
    expect(Array.from(backing.keys()).some((k) => k.includes('.wipePending.'))).toBe(true);

    // Even across a cold restart (fresh store instance), once Keychain is readable again, load() retries and finishes the wipe.
    failMetaGet = false;
    const restartedStore = createLiveRecordingNotesOfflineStore(kv);
    expect(await restartedStore.load(SCOPE_A)).toBeNull();
    expect(Array.from(backing.keys()).some((k) => k.includes('.meta.'))).toBe(false);
    expect(Array.from(backing.keys()).some((k) => k.includes('.chunk.'))).toBe(false);
    expect(Array.from(backing.keys()).some((k) => k.includes('.wipePending.'))).toBe(false);

    // Save again and test chunk removal failure during wipe -> CLEANUP_KEY preserves index for retry on next launch.
    await restartedStore.save(SCOPE_A, {
      startedAtMs: 1_700_000_096_000,
      title: 'Cleanup retry check',
      pendingNotes: [{ elapsedSeconds: 10, text: '[Rủi ro] Không bỏ sót chunk' }],
      draftText: 'Nháp',
      updatedAtMs: 1_700_000_096_100,
    });
    failChunkRemove = true;
    await restartedStore.clear();
    expect(Array.from(backing.keys()).some((k) => k.includes('.cleanup.'))).toBe(true);
    expect(Array.from(backing.keys()).some((k) => k.includes('.chunk.'))).toBe(true);

    failChunkRemove = false;
    expect(await restartedStore.load(SCOPE_A)).toBeNull();
    expect(Array.from(backing.keys()).some((k) => k.includes('.chunk.'))).toBe(false);
    expect(Array.from(backing.keys()).some((k) => k.includes('.cleanup.'))).toBe(false);
  });

  it('preserves persisted draftText before remount rehydration settles across marker tap, orphan reconcile, and Stop', async () => {
    // 1) Marker tap before load() settles preserves stored draftText in Keychain and still restores it into UI.
    const backing1 = memoryStore();
    const realStore1 = createLiveRecordingNotesOfflineStore(backing1);
    await realStore1.save(SCOPE_A, {
      startedAtMs: 1_700_000_100_000,
      title: 'Pre-hydration marker tap',
      pendingNotes: [],
      draftText: 'Nháp chưa kịp rehydrate',
      updatedAtMs: 1_700_000_100_100,
    });
    const gate1: { release: (() => void) | null } = { release: null };
    const gatedStore1: ReturnType<typeof createLiveRecordingNotesOfflineStore> = {
      epoch: () => realStore1.epoch(),
      load: vi.fn(
        (scope: LiveRecordingNotesScope) =>
          new Promise<PersistedLiveRecordingNotes | null>((resolve, reject) => {
            gate1.release = () => {
              void realStore1.load(scope).then(resolve, reject);
            };
          }),
      ),
      save: (scope, draft, options) => realStore1.save(scope, draft, options),
      clearScope: (scope) => realStore1.clearScope(scope),
      clear: () => realStore1.clear(),
    };
    const active1 = createActiveRecordingStore();
    active1.set(makeActiveMeta({ title: 'Pre-hydration marker tap', startedAtMs: 1_700_000_100_000 }));
    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: createFakeRecorder({
          state: 'recording',
          durationMs: 25_000,
          canPause: true,
          backgroundEnabled: true,
        }).port,
        activeStore: active1,
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: gatedStore1,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    let tree = await activeDriver.settle();
    const riskBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === liveNotesText('vi', 'tagA11y', { tag: 'Rủi ro', time: '[00:25]' }),
    );
    (riskBtn!.props['onPress'] as () => void)();
    tree = await activeDriver.settle();
    // Keychain must contain BOTH the new marker AND the preserved unhydrated draftText!
    const storedAfterMarker = await realStore1.load(SCOPE_A);
    expect(storedAfterMarker?.pendingNotes).toEqual([{ elapsedSeconds: 25, text: '[Rủi ro]' }]);
    expect(storedAfterMarker?.draftText).toBe('Nháp chưa kịp rehydrate');
    // Releasing load() restores draftText into the TextInput too.
    gate1.release!();
    tree = await activeDriver.settle();
    const inputAfterRelease = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(inputAfterRelease?.props['value']).toBe('Nháp chưa kịp rehydrate');

    // 2) Orphan reconcile before load() settles preserves stored draftText in Keychain for idle recovery.
    activeDriver.unmount();
    activeDriver = null;
    const realStore2 = createLiveRecordingNotesOfflineStore(memoryStore());
    await realStore2.save(SCOPE_A, {
      startedAtMs: 1_700_000_101_000,
      title: 'Pre-hydration orphan',
      pendingNotes: [{ elapsedSeconds: 10, text: '[Câu hỏi] Giữ nguyên' }],
      draftText: 'Nháp trước khi orphan',
      updatedAtMs: 1_700_000_101_100,
    });
    const active2 = createActiveRecordingStore();
    active2.set(
      makeActiveMeta({
        title: 'Pre-hydration orphan',
        startedAtMs: 1_700_000_101_000,
        pendingNotes: [{ elapsedSeconds: 10, text: '[Câu hỏi] Giữ nguyên' }],
      }),
    );
    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: createFakeRecorder({
          state: 'idle',
          durationMs: 0,
          canPause: false,
          backgroundEnabled: false,
        }).port,
        activeStore: active2,
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: realStore2,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    await activeDriver.settle();
    const storedAfterOrphan = await realStore2.load(SCOPE_A);
    expect(storedAfterOrphan?.draftText).toBe('Nháp trước khi orphan');
    expect(storedAfterOrphan?.pendingNotes).toEqual([{ elapsedSeconds: 10, text: '[Câu hỏi] Giữ nguyên' }]);

    // 3) Stop before remount rehydration settles merges persisted draftText into enqueued pendingNotes.
    activeDriver.unmount();
    activeDriver = null;
    const realStore3 = createLiveRecordingNotesOfflineStore(memoryStore());
    await realStore3.save(SCOPE_A, {
      startedAtMs: 1_700_000_102_000,
      title: 'Pre-hydration stop',
      pendingNotes: [{ elapsedSeconds: 30, text: '[Quyết định] Chốt sớm' }],
      draftText: 'Nháp cuối trước khi stop ngay',
      updatedAtMs: 1_700_000_102_100,
    });
    const gatedStore3: ReturnType<typeof createLiveRecordingNotesOfflineStore> = {
      epoch: () => realStore3.epoch(),
      load: vi.fn((scope: LiveRecordingNotesScope) => {
        // Delay first mount load, resolve direct Stop load immediately.
        if ((gatedStore3.load as ReturnType<typeof vi.fn>).mock.calls.length === 1) {
          return new Promise<PersistedLiveRecordingNotes | null>(() => undefined);
        }
        return realStore3.load(scope);
      }),
      save: (scope, draft, options) => realStore3.save(scope, draft, options),
      clearScope: (scope) => realStore3.clearScope(scope),
      clear: () => realStore3.clear(),
    };
    const active3 = createActiveRecordingStore();
    active3.set(
      makeActiveMeta({
        title: 'Pre-hydration stop',
        startedAtMs: 1_700_000_102_000,
        pendingNotes: [{ elapsedSeconds: 30, text: '[Quyết định] Chốt sớm' }],
      }),
    );
    const stopCtrl = createFakeController();
    const enqueuedInputs: Array<{ pendingNotes?: readonly { elapsedSeconds: number; text?: string }[] }> = [];
    stopCtrl.enqueue = vi.fn(async (_scope, input) => {
      enqueuedInputs.push(input);
      return { ok: true as const, item: {} as QueuedMeetingRecording, items: [] };
    });
    activeDriver = createScreenDriver();
    activeDriver.render(
      makeProps({
        recorderPort: createFakeRecorder({
          state: 'recording',
          durationMs: 65_000,
          canPause: true,
          backgroundEnabled: true,
        }).port,
        controller: stopCtrl,
        activeStore: active3,
        heldStore: createHeldRecordingStore(),
        liveNotesOfflineStore: gatedStore3,
        isReadOnly: false,
        locale: 'vi',
      }),
    );
    tree = await activeDriver.settle();
    const stopBtn = findElementsByType(tree, stubComponents.PrimaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.stopButton'),
    );
    (stopBtn!.props['onPress'] as () => void)();
    await activeDriver.settle();
    expect(enqueuedInputs).toHaveLength(1);
    expect(enqueuedInputs[0]?.pendingNotes).toEqual([
      { elapsedSeconds: 30, text: '[Quyết định] Chốt sớm' },
      { elapsedSeconds: 65, text: 'Nháp cuối trước khi stop ngay' },
    ]);
  });
});
