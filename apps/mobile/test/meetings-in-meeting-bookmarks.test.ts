// SPDX-License-Identifier: AGPL-3.0-only
// Tests for 1-tap Moment Bookmarks and inline tagged notes during live mobile recording (issue #12366):
// canonical VI/EN tag formatting, duplicate leading-tag stripping, Hermes-safe sanitization,
// NOTES_APPEND_TEXT_MAX / NOTES_BODY_MAX cap enforcement, paused elapsed freeze,
// activeRecordingStore persistence across unmounts, post-stop notesAppend uploader flushing,
// and RecordMeetingScreen touch-target/a11y/lock/tenant guards.

import type { LudyClient } from '@ludy/client';
import type { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator, MESSAGES, type Locale } from '../src/i18n.ts';
import type { AudioRecorderPort, AudioRecorderStatus, RecordedMeetingAudio } from '../src/platform/audio-recorder.ts';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import { clearCaptureConfigCache } from '../src/screens/capture/uploader.ts';
import {
  createActiveRecordingStore,
  createHeldRecordingStore,
  type ActiveRecordingSessionMeta,
} from '../src/screens/meetings/active-recording.ts';
import type { MeetingLinkTargets } from '../src/screens/meetings/model.ts';
import {
  appendPendingMomentNote,
  countNotesBodyPoints,
  formatMomentTagPrefix,
  formatQuickNoteLine,
  isMobileMomentTag,
  MOBILE_MOMENT_TAGS,
  momentTagLabelKey,
  NOTES_APPEND_TEXT_MAX,
  NOTES_BODY_MAX,
  type MeetingConsentPolicy,
  type MobileMomentTag,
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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

type QueryKind = 'consent-policy' | 'link-targets';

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
  locale: 'vi' as Locale,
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
type ScreenProps = Parameters<typeof RecordMeetingScreen>[0];

const MOBILE_ROOT = join(import.meta.dirname, '..');
const tVi = createTranslator('vi');
const tEn = createTranslator('en');
const SERVER = 'https://api.example.test';
const ORG_ID_A = '11111111-1111-4111-8111-111111111111';
const ORG_ID_B = '22222222-2222-4222-8222-222222222222';
const ORG_SLUG_A = 'org-alpha';
const ORG_SLUG_B = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_ID = '00000000-0000-4000-8000-000000000701';
const FILE_ID = '00000000-0000-4000-8000-000000000801';
const AUDIO_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);

function makeAsset(overrides: Partial<RecordedMeetingAudio> = {}): RecordedMeetingAudio {
  return {
    uri: 'file:///var/mobile/meeting-1.m4a',
    filename: 'meeting-1.m4a',
    mimeType: 'audio/mp4',
    sizeBytes: AUDIO_BYTES.byteLength,
    durationMs: 65_000,
    ...overrides,
  };
}

function makeActiveMeta(overrides: Partial<ActiveRecordingSessionMeta> = {}): ActiveRecordingSessionMeta {
  return {
    serverUrl: SERVER,
    orgId: ORG_ID_A,
    orgSlug: ORG_SLUG_A,
    userId: USER_A,
    title: 'Họp chốt giá với khách',
    language: 'vi',
    visibility: 'attendees',
    summaryTemplate: 'customer',
    consentMethod: 'told_at_start',
    consentPolicy: 'standard',
    pendingNotes: [],
    ...overrides,
  };
}

function createFakeRecorder(initialStatus?: Partial<AudioRecorderStatus>) {
  let status: AudioRecorderStatus = {
    state: 'recording',
    durationMs: 65_400,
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
      const asset = makeAsset({ durationMs: status.durationMs || 65_000 });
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
    enqueue: vi.fn(async () => ({ ok: false as const, reason: 'invalid_scope' as const })),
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

function findLiveViewsContaining(
  node: ReactNode,
  textSubstring: string,
): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.View).filter((view) => {
    if (!view.props['accessibilityLiveRegion']) return false;
    return collectText(view).join(' ').includes(textSubstring);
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

describe('Mobile Moment Bookmarks model helpers (#12366)', () => {
  it('supports all 4 canonical tags in VI and EN and fails closed on unknown tags', () => {
    expect(MOBILE_MOMENT_TAGS).toEqual(['important', 'action', 'decision', 'pricing']);
    const expectedVi: Record<MobileMomentTag, string> = {
      important: '[Quan trọng]',
      action: '[Việc cần làm]',
      decision: '[Quyết định]',
      pricing: '[Giá/Chốt]',
    };
    const expectedEn: Record<MobileMomentTag, string> = {
      important: '[Important]',
      action: '[Action]',
      decision: '[Decision]',
      pricing: '[Pricing/Deal]',
    };
    for (const tag of MOBILE_MOMENT_TAGS) {
      expect(isMobileMomentTag(tag)).toBe(true);
      expect(formatMomentTagPrefix(tag, 'vi')).toBe(expectedVi[tag]);
      expect(formatMomentTagPrefix(tag, 'en')).toBe(expectedEn[tag]);
      expect(formatMomentTagPrefix(tag, 'en-US' as unknown as 'en')).toBe(expectedEn[tag]);
    }
    expect(isMobileMomentTag('question')).toBe(false);
    expect(isMobileMomentTag(null)).toBe(false);
    expect(formatMomentTagPrefix('unknown' as unknown as MobileMomentTag, 'vi')).toBe('');
    expect(
      appendPendingMomentNote([], {
        durationMs: 10_000,
        tag: 'unknown' as unknown as MobileMomentTag,
        locale: 'vi',
      }),
    ).toEqual({ ok: false, reason: 'invalid_tag' });
  });

  it('appends 1-tap empty-draft moment bookmarks and respects paused frozen elapsed time', () => {
    const r1 = appendPendingMomentNote([], {
      durationMs: 125_900,
      tag: 'important',
      locale: 'vi',
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.note).toEqual({ elapsedSeconds: 125, text: '[Quan trọng]' });
    expect(r1.includedDraft).toBe(false);
    expect(formatQuickNoteLine(r1.note.elapsedSeconds, r1.note.text)).toBe('[02:05] [Quan trọng]');

    // Paused recording freezes durationMs at 125_900; tapping a second tag keeps [02:05].
    const r2 = appendPendingMomentNote(r1.notes, {
      durationMs: 125_900,
      tag: 'pricing',
      locale: 'en',
      draftText: '   \t\r\n\u200B\u202E  ',
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.note).toEqual({ elapsedSeconds: 125, text: '[Pricing/Deal]' });
    expect(r2.includedDraft).toBe(false);
    expect(formatQuickNoteLine(r2.note.elapsedSeconds, r2.note.text)).toBe('[02:05] [Pricing/Deal]');
  });

  it('strips duplicate leading canonical and legacy tags while scrubbing unsafe Unicode (Hermes-safe)', () => {
    const nfdWithBidi = `\u202E[${'Quan trọng'.normalize('NFD')}]  \u200B  Cho\u0302\u0301t\ngia\u0301\u0007\u{E0041} 50tr\ud800 `;
    const res1 = appendPendingMomentNote([], {
      durationMs: 30_000,
      tag: 'important',
      locale: 'vi',
      draftText: nfdWithBidi,
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    expect(res1.note).toEqual({ elapsedSeconds: 30, text: '[Quan trọng] Chốt giá 50tr' });
    expect(res1.includedDraft).toBe(true);

    // Replacing a different canonical or legacy tag does not stack duplicate prefixes.
    const res2 = appendPendingMomentNote(res1.notes, {
      durationMs: 40_000,
      tag: 'action',
      locale: 'vi',
      draftText: '[Giá / Chốt] [Question] Gửi báo giá trước thứ 6',
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(res2.note).toEqual({
      elapsedSeconds: 40,
      text: '[Việc cần làm] Gửi báo giá trước thứ 6',
    });

    // Draft containing only a canonical tag resolves to the tapped tag without trailing whitespace.
    const res3 = appendPendingMomentNote(res2.notes, {
      durationMs: 45_000,
      tag: 'decision',
      locale: 'en',
      draftText: '[Decision]',
    });
    expect(res3.ok).toBe(true);
    if (!res3.ok) return;
    expect(res3.note).toEqual({ elapsedSeconds: 45, text: '[Decision]' });
    expect(res3.includedDraft).toBe(true);

    // Non-boundary bracket word is preserved.
    const res4 = appendPendingMomentNote(res3.notes, {
      durationMs: 50_000,
      tag: 'action',
      locale: 'en',
      draftText: '[Action]able next step',
    });
    expect(res4.ok).toBe(true);
    if (!res4.ok) return;
    expect(res4.note).toEqual({ elapsedSeconds: 50, text: '[Action] [Action]able next step' });
  });

  it('enforces NOTES_APPEND_TEXT_MAX surrogate-safely and rejects NOTES_BODY_MAX overflow without mutating', () => {
    const longEmojiDraft = '😀'.repeat(300);
    const capped = appendPendingMomentNote([], {
      durationMs: 10_000,
      tag: 'important',
      locale: 'vi',
      draftText: longEmojiDraft,
    });
    expect(capped.ok).toBe(true);
    if (!capped.ok) return;
    expect((capped.note.text ?? '').length).toBeLessThanOrEqual(NOTES_APPEND_TEXT_MAX);
    expect(capped.note.text?.startsWith('[Quan trọng] ')).toBe(true);
    // Ensure truncation never left a trailing lone high surrogate.
    const lastCode = (capped.note.text ?? '').charCodeAt((capped.note.text ?? '').length - 1);
    expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);

    // Fill right up to NOTES_BODY_MAX and verify overflow returns too_long without mutating existing list.
    const chunk = 'a'.repeat(NOTES_APPEND_TEXT_MAX - 20);
    let list = capped.notes;
    while (countNotesBodyPoints(list) + 1 + `[00:10] [Quan trọng] ${chunk}`.length <= NOTES_BODY_MAX) {
      const next = appendPendingMomentNote(list, {
        durationMs: 10_000,
        tag: 'important',
        locale: 'vi',
        draftText: chunk,
      });
      expect(next.ok).toBe(true);
      if (!next.ok) break;
      list = next.notes;
    }
    const beforeSnapshot = [...list];
    const overflow = appendPendingMomentNote(list, {
      durationMs: 12_000,
      tag: 'pricing',
      locale: 'vi',
      draftText: chunk,
    });
    expect(overflow).toEqual({ ok: false, reason: 'too_long' });
    expect(list).toEqual(beforeSnapshot);
  });

  it('persists moment bookmarks in activeRecordingStore and flushes cleanly via recording-uploader notesAppend', async () => {
    clearCaptureConfigCache();
    const activeStore = createActiveRecordingStore();
    activeStore.set(makeActiveMeta({ serverUrl: UPLOADER_SERVER }));

    const step1 = appendPendingMomentNote(activeStore.get()?.pendingNotes ?? [], {
      durationMs: 12_500,
      tag: 'important',
      locale: 'vi',
    });
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;
    activeStore.update((cur) => ({ ...cur, pendingNotes: step1.notes }));

    const step2 = appendPendingMomentNote(activeStore.get()?.pendingNotes ?? [], {
      durationMs: 45_000,
      tag: 'pricing',
      locale: 'vi',
      draftText: 'Chốt giá 50 triệu',
    });
    expect(step2.ok).toBe(true);
    if (!step2.ok) return;
    activeStore.update((cur) => ({ ...cur, pendingNotes: step2.notes }));

    const persistedNotes = activeStore.get()?.pendingNotes ?? [];
    expect(persistedNotes).toEqual([
      { elapsedSeconds: 12, text: '[Quan trọng]' },
      { elapsedSeconds: 45, text: '[Giá/Chốt] Chốt giá 50 triệu' },
    ]);

    const scope: MeetingRecordingScope = {
      serverUrl: UPLOADER_SERVER,
      orgId: ORG_ID_A,
      orgSlug: ORG_SLUG_A,
      userId: USER_A,
    };
    const store = createMeetingRecordingQueueStore(memoryStore());
    const notePayloads: Array<Record<string, unknown>> = [];
    const { fn: fetchFn } = scriptedFetch({
      [`${UPLOADER_SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: false })],
      [`${UPLOADER_SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_ID }),
            notesAppend: async (input: Record<string, unknown>) => {
              notePayloads.push(input);
              return { meetingId: MEETING_ID, saved: true as const, updatedAt: '2026-12-24T03:00:00.000Z' };
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
      deleteLocalFile: async () => undefined,
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    const enqueued = await controller.enqueue(
      scope,
      {
        title: 'Họp chốt giá với khách',
        language: 'vi',
        visibility: 'attendees',
        summaryTemplate: 'customer',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        pendingNotes: persistedNotes,
        asset: makeAsset(),
      },
      { autoDrain: false },
    );
    expect(enqueued.ok).toBe(true);

    const drained = await controller.drain(scope);
    expect(drained.uploadedCount).toBe(1);
    expect(notePayloads).toEqual([
      { meetingId: MEETING_ID, elapsedSeconds: 12, text: '[Quan trọng]' },
      { meetingId: MEETING_ID, elapsedSeconds: 45, text: '[Giá/Chốt] Chốt giá 50 triệu' },
    ]);
  });
});

describe('RecordMeetingScreen 1-tap Moment Bookmarks HUD (#12366)', () => {
  let activeDriver: ReturnType<typeof createScreenDriver> | null = null;

  beforeEach(() => {
    runtimeHarness.epoch = 1;
    runtimeHarness.locale = 'vi';
    queryHarness.qc = {
      invalidateQueries: queryHarness.invalidateQueries,
    } as unknown as QueryClient;
  });

  afterEach(() => {
    if (activeDriver) {
      activeDriver.unmount();
      activeDriver = null;
    }
    vi.clearAllMocks();
  });

  it('renders 4 >= 48px Moment Tag buttons with [MM:SS] a11y labels, appends 1-tap and tagged inline notes, and keeps existing controls intact', async () => {
    const activeStore = createActiveRecordingStore();
    activeStore.set(makeActiveMeta());
    const fakeRecorder = createFakeRecorder({
      state: 'recording',
      durationMs: 65_400,
      canPause: true,
      backgroundEnabled: true,
    });

    activeDriver = createScreenDriver();
    activeDriver.render(makeProps({ recorderPort: fakeRecorder.port, activeStore, locale: 'vi' }));
    let tree = await activeDriver.settle();

    // Verify all 4 Moment Tag Pressables have >= 48px touch targets and clear [01:05] a11y labels.
    const pressables = findElementsByType(tree, stubComponents.Pressable);
    const momentButtons = MOBILE_MOMENT_TAGS.map((tag) => {
      const tagLabel = tVi(momentTagLabelKey(tag));
      const expectedA11y = tVi('meetings.record.momentTagA11y', { tag: tagLabel, time: '[01:05]' });
      const btn = pressables.find((el) => el.props['accessibilityLabel'] === expectedA11y);
      expect(btn, `missing moment button for ${tag}`).toBeDefined();
      expect(btn!.props['accessibilityRole']).toBe('button');
      const style = btn!.props['style'] as Record<string, unknown>;
      expect(style['minHeight']).toBeGreaterThanOrEqual(48);
      expect(style['minWidth']).toBeGreaterThanOrEqual(48);
      return { tag, btn: btn! };
    });

    // Existing generic bookmark button and quick-note controls remain intact.
    const genericBookmark = findElementsByType(tree, stubComponents.SecondaryButton).find(
      (el) => el.props['label'] === tVi('meetings.record.bookmarkButton', { time: '[01:05]' }),
    );
    expect(genericBookmark).toBeDefined();

    // 1 tap on Quan trọng with empty draft appends immediately and shows polite status feedback.
    (momentButtons[0]!.btn.props['onPress'] as () => void)();
    tree = activeDriver.flushDirty();

    expect(activeStore.get()?.pendingNotes).toEqual([{ elapsedSeconds: 65, text: '[Quan trọng]' }]);
    const expectedSavedVi = tVi('meetings.record.momentSaved', {
      time: '[01:05]',
      tag: tVi('meetings.record.momentTag.important'),
    });
    const savedLiveViews = findLiveViewsContaining(tree, expectedSavedVi);
    expect(savedLiveViews.length).toBeGreaterThan(0);
    expect(savedLiveViews[0]!.props['accessibilityLiveRegion']).toBe('polite');
    expect(collectText(tree)).toContain('[01:05] [Quan trọng]');

    // Type an inline note with duplicate leading tag and tap Giá/Chốt -> appends cleanly and clears noteDraft.
    const noteInput = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(noteInput).toBeDefined();
    (noteInput!.props['onChangeText'] as (v: string) => void)('[Quyết định] Chốt giảm 10%');
    tree = activeDriver.flushDirty();

    const pricingA11y = tVi('meetings.record.momentTagA11y', {
      tag: tVi('meetings.record.momentTag.pricing'),
      time: '[01:05]',
    });
    const pricingBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === pricingA11y,
    );
    expect(pricingBtn).toBeDefined();
    (pricingBtn!.props['onPress'] as () => void)();
    tree = activeDriver.flushDirty();

    expect(activeStore.get()?.pendingNotes).toEqual([
      { elapsedSeconds: 65, text: '[Quan trọng]' },
      { elapsedSeconds: 65, text: '[Giá/Chốt] Chốt giảm 10%' },
    ]);
    const clearedInput = findElementsByType(tree, stubComponents.TextInput).find(
      (el) => el.props['accessibilityLabel'] === tVi('meetings.record.quickNoteLabel'),
    );
    expect(clearedInput!.props['value']).toBe('');
    expect(collectText(tree)).toContain('[01:05] [Giá/Chốt] Chốt giảm 10%');
  });

  it('supports EN locale labels/prefixes, preserves paused clock, and enforces actionLockRef + tenant guards', async () => {
    runtimeHarness.locale = 'en';
    const activeStore = createActiveRecordingStore();
    activeStore.set(makeActiveMeta({ language: 'en' }));
    const pauseDeferred = createDeferred<{ ok: true }>();
    const fakeRecorder = createFakeRecorder({
      state: 'paused',
      durationMs: 125_000,
      canPause: true,
      backgroundEnabled: true,
    });
    fakeRecorder.port.resume = vi.fn(() => pauseDeferred.promise);

    activeDriver = createScreenDriver();
    activeDriver.render(makeProps({ recorderPort: fakeRecorder.port, activeStore, locale: 'en' }));
    let tree = await activeDriver.settle();

    const actionA11y = tEn('meetings.record.momentTagA11y', {
      tag: tEn('meetings.record.momentTag.action'),
      time: '[02:05]',
    });
    const actionBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === actionA11y,
    );
    expect(actionBtn).toBeDefined();

    // Tap while paused uses frozen [02:05] and EN canonical prefix.
    (actionBtn!.props['onPress'] as () => void)();
    tree = activeDriver.flushDirty();
    expect(activeStore.get()?.pendingNotes).toEqual([{ elapsedSeconds: 125, text: '[Action]' }]);
    const savedEn = tEn('meetings.record.momentSaved', {
      time: '[02:05]',
      tag: tEn('meetings.record.momentTag.action'),
    });
    expect(findLiveViewsContaining(tree, savedEn).length).toBeGreaterThan(0);

    // Acquire actionLockRef synchronously via Resume and verify Moment Tag tap is blocked.
    const resumeBtn = findElementsByType(tree, stubComponents.SecondaryButton).find(
      (el) => el.props['label'] === tEn('meetings.record.resumeButton'),
    );
    expect(resumeBtn).toBeDefined();
    (resumeBtn!.props['onPress'] as () => void)();
    const lockedActionBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === actionA11y,
    );
    (lockedActionBtn!.props['onPress'] as () => void)();
    expect(activeStore.get()?.pendingNotes).toHaveLength(1);

    pauseDeferred.resolve({ ok: true });
    tree = await activeDriver.settle();

    // Cross-tenant swap without re-render cannot mutate foreign org's active recording.
    activeStore.set(makeActiveMeta({ orgId: ORG_ID_B, orgSlug: ORG_SLUG_B, userId: USER_B, pendingNotes: [] }));
    const staleBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === actionA11y,
    );
    (staleBtn!.props['onPress'] as () => void)();
    expect(activeStore.get()?.pendingNotes).toEqual([]);
    expect(activeStore.get()?.orgSlug).toBe(ORG_SLUG_B);
  });

  it('announces assertive alert when Moment Bookmark exceeds NOTES_BODY_MAX without mutating store', async () => {
    const activeStore = createActiveRecordingStore();
    const longLine = 'a'.repeat(491);
    const packedNotes = Array.from({ length: 12 }, (_, idx) => ({ elapsedSeconds: idx + 1, text: longLine }));
    activeStore.set(makeActiveMeta({ pendingNotes: packedNotes }));
    const fakeRecorder = createFakeRecorder({
      state: 'recording',
      durationMs: 30_000,
      canPause: true,
      backgroundEnabled: true,
    });

    activeDriver = createScreenDriver();
    activeDriver.render(makeProps({ recorderPort: fakeRecorder.port, activeStore, locale: 'vi' }));
    let tree = await activeDriver.settle();

    const importantA11y = tVi('meetings.record.momentTagA11y', {
      tag: tVi('meetings.record.momentTag.important'),
      time: '[00:30]',
    });
    const importantBtn = findElementsByType(tree, stubComponents.Pressable).find(
      (el) => el.props['accessibilityLabel'] === importantA11y,
    );
    expect(importantBtn).toBeDefined();
    (importantBtn!.props['onPress'] as () => void)();
    tree = activeDriver.flushDirty();

    expect(activeStore.get()?.pendingNotes).toHaveLength(12);
    const limitText = tVi('meetings.record.notesLimitReached', { max: String(NOTES_BODY_MAX) });
    const alertViews = findLiveViewsContaining(tree, limitText);
    expect(alertViews.length).toBeGreaterThan(0);
    expect(alertViews[0]!.props['accessibilityLiveRegion']).toBe('assertive');
    expect(alertViews[0]!.props['accessibilityRole']).toBe('alert');
  });
});

describe('Mobile Moment Bookmarks static invariants (#12366)', () => {
  it('enforces SPDX headers, Hermes regex safety, and zero em/en dashes across touched files and i18n keys', () => {
    const forbiddenRegexTokens = [`\\${'p'}{`, `\\${'P'}{`, `(?<${'='}`, `(?<${'!'}`] as const;
    const files = [
      'src/screens/meetings/recording-model.ts',
      'src/screens/meetings/RecordMeetingScreen.tsx',
      'test/meetings-recording-model.test.ts',
      'test/meetings-in-meeting-bookmarks.test.ts',
    ] as const;

    for (const rel of files) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.split('\n')[0], `${rel} SPDX`).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `${rel} em dash`).not.toContain('\u2014');
      expect(src, `${rel} en dash`).not.toContain('\u2013');
      if (rel.startsWith('src/')) {
        for (const token of forbiddenRegexTokens) {
          expect(src, `${rel} forbidden regex token ${token}`).not.toContain(token);
        }
      }
    }

    const momentKeys = [
      'meetings.record.momentTag.important',
      'meetings.record.momentTag.action',
      'meetings.record.momentTag.decision',
      'meetings.record.momentTag.pricing',
      'meetings.record.momentTagA11y',
      'meetings.record.momentSaved',
    ] as const;
    for (const key of momentKeys) {
      for (const locale of ['vi', 'en'] as const) {
        const text = MESSAGES[locale][key];
        expect(text.trim(), `${locale}.${key}`).not.toBe('');
        expect(text, `${locale}.${key}`).not.toMatch(/[\u2013\u2014]/);
      }
    }
  });
});
