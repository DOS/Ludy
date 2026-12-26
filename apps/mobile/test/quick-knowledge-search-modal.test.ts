// SPDX-License-Identifier: AGPL-3.0-only
// Component and multi-tenant fencing tests for QuickKnowledgeSearchModal and MeetingsListScreen
// integration (#12576): instant offline search (0 network calls on keystroke), submit-only bounded
// online loaders (25/25/20), viewer/blocked gating, direct jump on hit tap, and session/epoch/seq fencing.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { CachedMeetingsSnapshot } from '../src/screens/meetings/cache.ts';
import { getMobileHubSmartViewsCopy } from '../src/screens/meetings/hub-smart-views-model.ts';
import { getMobileInstantSearchCopy } from '../src/screens/meetings/instant-search-model.ts';
import type {
  DecisionRegisterRow,
  MeetingActionItem,
  MeetingDetail,
  MeetingListItem,
  MeetingSearchHit,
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
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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

const SERVER_A = 'https://a.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const MEETING_1 = '33333333-3333-4333-8333-333333333333';
const MEETING_2 = '44444444-4444-4444-8444-444444444444';
const ACTION_1 = '88888888-8888-4888-8888-888888888881';
const SEGMENT_1 = '99999999-9999-4999-8999-999999999991';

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

const sessionListeners = vi.hoisted(() => new Set<() => void>());

const runtimeHarness = vi.hoisted(() => ({
  epoch: 1,
  sessionState: {
    status: 'active',
    serverUrl: 'https://a.example.test',
    orgSlug: 'org-alpha',
  } as SessionState,
  boundUserId: '11111111-1111-4111-8111-111111111111' as string | null,
  reportKernelError: vi.fn(),
}));

const actionsMock = vi.hoisted(() => ({
  loadDecisionRegister: vi.fn(),
  loadOpenActionItems: vi.fn(),
  searchMeetingTranscripts: vi.fn(),
}));

const stubs = vi.hoisted(() => {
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
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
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
    ChoiceChip,
    PrimaryButton,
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
    useEffect: ((effect: () => Cleanup, deps?: readonly unknown[]) => {
      const idx = hookDriver.effectCursor++;
      const existing = hookDriver.effects[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.pendingEffects.push({ idx, effect, deps });
      }
    }) as typeof actual.useEffect,
  };
});

vi.mock('react-native', () => ({
  ActivityIndicator: stubs.ActivityIndicator,
  Modal: stubs.Modal,
  Pressable: stubs.Pressable,
  ScrollView: stubs.ScrollView,
  Text: stubs.Text,
  TextInput: stubs.TextInput,
  View: stubs.View,
}));

vi.mock('../src/runtime.ts', () => ({
  clientFor: () => ({}),
  meetingsCache: {
    epoch: () => runtimeHarness.epoch,
  },
  session: {
    state: () => runtimeHarness.sessionState,
    boundUserId: () => runtimeHarness.boundUserId,
    reportKernelError: (err: unknown) => runtimeHarness.reportKernelError(err),
    subscribe: (listener: () => void) => {
      sessionListeners.add(listener);
      return () => {
        sessionListeners.delete(listener);
      };
    },
  },
}));

vi.mock('../src/screens/meetings/actions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/actions.ts')>();
  return {
    ...actual,
    loadDecisionRegister: (...args: unknown[]) => actionsMock.loadDecisionRegister(...args),
    loadOpenActionItems: (...args: unknown[]) => actionsMock.loadOpenActionItems(...args),
    searchMeetingTranscripts: (...args: unknown[]) => actionsMock.searchMeetingTranscripts(...args),
  };
});

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: stubs.Badge,
  Banner: stubs.Banner,
  Body: stubs.Body,
  ChoiceChip: stubs.ChoiceChip,
  PrimaryButton: stubs.PrimaryButton,
  SecondaryButton: stubs.SecondaryButton,
  Title: stubs.Title,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>({}, { get: () => ({}) }),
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

import {
  QuickKnowledgeSearchModal,
  type QuickKnowledgeSearchModalProps,
} from '../src/screens/meetings/QuickKnowledgeSearchModal.tsx';

function resetHarness() {
  for (const eff of hookDriver.effects) {
    if (eff && typeof eff.cleanup === 'function') eff.cleanup();
  }
  hookDriver.states.length = 0;
  hookDriver.stateCursor = 0;
  hookDriver.refs.length = 0;
  hookDriver.refCursor = 0;
  hookDriver.memos.length = 0;
  hookDriver.memoCursor = 0;
  hookDriver.effects.length = 0;
  hookDriver.effectCursor = 0;
  hookDriver.pendingEffects.length = 0;
  hookDriver.dirty = false;

  sessionListeners.clear();
  runtimeHarness.epoch = 1;
  runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A };
  runtimeHarness.boundUserId = USER_1;
  runtimeHarness.reportKernelError.mockReset();

  actionsMock.loadDecisionRegister.mockReset();
  actionsMock.loadOpenActionItems.mockReset();
  actionsMock.searchMeetingTranscripts.mockReset();
}

function unmountModal() {
  for (let i = 0; i < hookDriver.effects.length; i += 1) {
    const eff = hookDriver.effects[i];
    if (eff && typeof eff.cleanup === 'function') eff.cleanup();
    hookDriver.effects[i] = undefined;
  }
}

function renderOnce(props: QuickKnowledgeSearchModalProps): ReactNode {
  hookDriver.stateCursor = 0;
  hookDriver.refCursor = 0;
  hookDriver.memoCursor = 0;
  hookDriver.effectCursor = 0;
  hookDriver.dirty = false;
  return QuickKnowledgeSearchModal(props);
}

function flushEffects() {
  const queue = hookDriver.pendingEffects.splice(0, hookDriver.pendingEffects.length);
  for (const item of queue) {
    const prev = hookDriver.effects[item.idx];
    if (prev && typeof prev.cleanup === 'function') prev.cleanup();
    const cleanup = item.effect();
    hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
  }
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function renderAndSettle(props: QuickKnowledgeSearchModalProps): Promise<ReactNode> {
  let tree = renderOnce(props);
  for (let i = 0; i < 6; i += 1) {
    flushEffects();
    await flushMicrotasks(4);
    if (!hookDriver.dirty && hookDriver.pendingEffects.length === 0) break;
    tree = renderOnce(props);
  }
  return tree;
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (
    node === null ||
    node === undefined ||
    typeof node === 'boolean' ||
    typeof node === 'string' ||
    typeof node === 'number'
  ) {
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (isValidElement(node)) {
    out.push(node);
    const props = node.props as Record<string, unknown>;
    if ('children' in props) collectElements(props.children as ReactNode, out);
  }
  return out;
}

function findByType(tree: ReactNode, type: unknown): ReactElement[] {
  return collectElements(tree).filter((el) => el.type === type);
}

function flattenTextNode(node: unknown): string | null {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) {
    const parts = node
      .map((child) => {
        if (typeof child === 'string') return child;
        if (isValidElement(child)) {
          const cp = child.props as { children?: unknown };
          return flattenTextNode(cp.children) ?? '';
        }
        return '';
      })
      .join('');
    return parts.length > 0 ? parts : null;
  }
  return null;
}

function findTexts(tree: ReactNode): string[] {
  return [
    ...findByType(tree, stubs.Text),
    ...findByType(tree, stubs.Body),
    ...findByType(tree, stubs.Badge),
  ]
    .map((el) => {
      const p = el.props as { children?: unknown; label?: unknown };
      const flattened = flattenTextNode(p.children);
      if (flattened !== null) return flattened;
      if (typeof p.label === 'string') return p.label;
      return null;
    })
    .filter((v): v is string => v !== null);
}

function makeMeeting(id: string, title: string): MeetingListItem {
  return {
    id,
    title,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_1,
    startedAt: '2026-12-23T09:00:00.000Z',
    endedAt: '2026-12-23T09:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: 'Phòng họp A',
    audioRetentionDate: '2026-12-31',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 2,
    createdAt: '2026-12-23T08:55:00.000Z',
    updatedAt: '2026-12-23T09:35:00.000Z',
    labels: [],
  };
}

function makeDetail(item: MeetingListItem): MeetingDetail {
  return {
    ...item,
    consentMethod: 'told_at_start',
    consentConfirmedBy: USER_1,
    consentConfirmedAt: item.createdAt,
    consentNoticeVersion: 'v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [USER_1],
    videoRetentionDate: null,
    isRecorder: false,
    minutesTemplate: null,
  };
}

function makeSampleSnapshot(): CachedMeetingsSnapshot {
  const m1 = makeMeeting(MEETING_1, 'Họp triển khai khách hàng Alpha');
  const action1: MeetingActionItem = {
    id: ACTION_1,
    stage: 'published',
    status: 'suggested',
    title: 'Gửi hóa đơn thanh toán đợt 1',
    who: 'Minh',
    whoUserId: USER_1,
    when: '29/12',
    whenDate: '2026-12-29',
    transcriptSeconds: 45,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
  };
  return {
    v: 1,
    serverUrl: SERVER_A,
    orgSlug: ORG_A,
    userId: USER_1,
    savedAt: Date.now(),
    meetings: [m1],
    details: {
      [MEETING_1]: {
        meetingId: MEETING_1,
        cachedAt: Date.now(),
        meeting: makeDetail(m1),
        results: {
          meetingId: MEETING_1,
          isRecorder: false,
          draft: {
            id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
            feature: 'manual',
            stage: 'draft',
            summary: 'Bản nháp bí mật không được hiện',
            decisions: ['Quyết định nháp bí mật'],
            tainted: false,
          },
          published: {
            id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
            feature: 'manual',
            stage: 'published',
            summary: 'Thống nhất lịch đặt cọc ngày 29/12.',
            decisions: ['Khách hàng chuyển khoản thanh toán trước 29/12'],
            tainted: false,
          },
          items: [action1],
          transcriptDraft: 0,
          transcriptUnread: 0,
          transcriptUnreadKey: '',
        },
      },
    },
  };
}

function defaultProps(overrides: Partial<QuickKnowledgeSearchModalProps> = {}): QuickKnowledgeSearchModalProps {
  const snap = makeSampleSnapshot();
  return {
    visible: true,
    serverUrl: SERVER_A,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    locale: 'vi',
    isReadOnly: false,
    isBlocked: false,
    meetings: snap.meetings,
    cachedSnapshot: snap,
    onClose: vi.fn(),
    onOpenMeeting: vi.fn(),
    onScopeRevoked: vi.fn(),
    ...overrides,
  };
}

function notifySessionListeners() {
  for (const fn of sessionListeners) fn();
}

describe('QuickKnowledgeSearchModal (#12576)', () => {
  const copy = getMobileHubSmartViewsCopy('vi');
  const instantCopy = getMobileInstantSearchCopy('vi');

  beforeEach(() => {
    resetHarness();
  });

  afterEach(() => {
    unmountModal();
  });

  it('blocks rendering and closes when role is viewer or isBlocked is true', async () => {
    const onClose = vi.fn();
    let tree = await renderAndSettle(defaultProps({ role: 'viewer', onClose }));
    expect(tree).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    unmountModal();
    resetHarness();
    const onCloseBlocked = vi.fn();
    tree = await renderAndSettle(defaultProps({ isBlocked: true, onClose: onCloseBlocked }));
    expect(tree).toBeNull();
    expect(onCloseBlocked).toHaveBeenCalledTimes(1);
    expect(actionsMock.loadDecisionRegister).not.toHaveBeenCalled();
    expect(actionsMock.loadOpenActionItems).not.toHaveBeenCalled();
    expect(actionsMock.searchMeetingTranscripts).not.toHaveBeenCalled();
  });

  it('searches cached published data instantly on keystroke with ZERO network calls and respects ADR-0047', async () => {
    const props = defaultProps({ isReadOnly: true });
    let tree = await renderAndSettle(props);

    const input = findByType(tree, stubs.TextInput)[0];
    expect(input).toBeDefined();
    (input!.props as { onChangeText: (v: string) => void }).onChangeText('thanh toan');
    tree = await renderAndSettle(props);

    // Zero network calls on keystroke (and submit button hidden when offline)
    expect(actionsMock.loadDecisionRegister).not.toHaveBeenCalled();
    expect(actionsMock.loadOpenActionItems).not.toHaveBeenCalled();
    expect(actionsMock.searchMeetingTranscripts).not.toHaveBeenCalled();
    expect(findByType(tree, stubs.PrimaryButton)).toHaveLength(0);

    const texts = findTexts(tree);
    expect(texts).toContain('Khách hàng chuyển khoản thanh toán trước 29/12');
    expect(texts).toContain('Gửi hóa đơn thanh toán đợt 1');
    expect(texts).toContain(copy.paymentPromiseBadge);
    expect(texts).toContain(copy.offlineOnlyNotice);

    // Unpublished draft text never surfaces
    (input!.props as { onChangeText: (v: string) => void }).onChangeText('nhap bi mat');
    tree = await renderAndSettle(props);
    expect(findTexts(tree)).toContain(copy.emptyResults);
  });

  it('runs bounded online search ONLY on explicit submit (25/25/20), filters by pills, handles partial errors, and jumps directly on tap', async () => {
    const onClose = vi.fn();
    const onOpenMeeting = vi.fn();
    const props = defaultProps({ onClose, onOpenMeeting });
    let tree = await renderAndSettle(props);

    const input = findByType(tree, stubs.TextInput)[0]!;

    // Single-character submit shows hint and makes 0 network calls
    (input.props as { onChangeText: (v: string) => void }).onChangeText('a');
    tree = await renderAndSettle(props);
    const submitShort = findByType(tree, stubs.PrimaryButton)[0]!;
    (submitShort.props as { onPress: () => void }).onPress();
    tree = await renderAndSettle(props);
    expect(findTexts(tree)).toContain(copy.minCharsOnlineHint);
    expect(actionsMock.loadDecisionRegister).not.toHaveBeenCalled();

    // Multi-char query: typing alone makes 0 network calls
    const input2 = findByType(tree, stubs.TextInput)[0]!;
    (input2.props as { onChangeText: (v: string) => void }).onChangeText('thanh toan');
    tree = await renderAndSettle(props);
    expect(actionsMock.loadDecisionRegister).not.toHaveBeenCalled();

    const decisionRow: DecisionRegisterRow = {
      meetingId: MEETING_2,
      meetingTitle: 'Họp công nợ Q4',
      heldAt: '2026-12-22T09:00:00Z',
      heldOn: '2026-12-22',
      seriesId: null,
      position: 1,
      text: 'Chốt thanh toán trước 30/12',
    };
    const quoteHit: MeetingSearchHit = {
      meetingId: MEETING_2,
      meetingTitle: 'Họp công nợ Q4',
      heldAt: '2026-12-22T09:00:00Z',
      segmentId: SEGMENT_1,
      startSeconds: 85,
      speakerLabel: 'Lan',
      text: 'Khách xác nhận chuyển khoản thanh toán 30/12',
      stage: 'published',
    };

    actionsMock.loadDecisionRegister.mockResolvedValueOnce({
      ok: true,
      value: {
        rows: [decisionRow],
        hasMore: false,
        series: [],
        deals: [],
        projects: [],
        dealOptions: [],
        projectOptions: [],
      },
    });
    actionsMock.loadOpenActionItems.mockResolvedValueOnce({
      ok: false,
      reason: 'network',
    });
    actionsMock.searchMeetingTranscripts.mockResolvedValueOnce({
      ok: true,
      value: { hits: [quoteHit], hasMore: false, capped: false },
    });

    const submitBtn = findByType(tree, stubs.PrimaryButton)[0]!;
    (submitBtn.props as { onPress: () => void }).onPress();
    await flushMicrotasks(6);
    tree = await renderAndSettle(props);

    // Bounded limits verified
    expect(actionsMock.loadDecisionRegister).toHaveBeenCalledWith(
      expect.objectContaining({ isOffline: false }),
      { role: 'member', q: 'thanh toan', limit: 25 },
    );
    expect(actionsMock.loadOpenActionItems).toHaveBeenCalledWith(
      expect.objectContaining({ isOffline: false }),
      { role: 'member', q: 'thanh toan', limit: 25, includeChart: false },
    );
    expect(actionsMock.searchMeetingTranscripts).toHaveBeenCalledWith(
      expect.objectContaining({ isOffline: false }),
      { role: 'member', q: 'thanh toan', limit: 20 },
    );

    // Partial error banner shown while decisions + quotes still render
    const texts = findTexts(tree);
    expect(texts).toContain(copy.partialErrorBanner(copy.sourceNames.actions));
    expect(texts).toContain('Chốt thanh toán trước 30/12');
    expect(texts).toContain('Khách xác nhận chuyển khoản thanh toán 30/12');

    // Filter to Transcript source tab -> tap quote card -> direct jump with segmentId + query + seekSeconds
    const quoteChip = findByType(tree, stubs.ChoiceChip).find((el) =>
      String((el.props as { label?: string }).label).startsWith(instantCopy.sourceTabs.transcript),
    );
    expect(quoteChip).toBeDefined();
    (quoteChip!.props as { onPress: () => void }).onPress();
    tree = await renderAndSettle(props);

    const hitCards = findByType(tree, stubs.Pressable);
    expect(hitCards).toHaveLength(1);
    const cardStyle = (hitCards[0]!.props as { style?: unknown }).style;
    expect(JSON.stringify(cardStyle)).toContain('"minHeight":48');
    (hitCards[0]!.props as { onPress: () => void }).onPress();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenMeeting).toHaveBeenCalledWith(MEETING_2, SEGMENT_1, 'thanh toan', 85);
  });

  it('clears and closes on sign-out, org switch, epoch bump, and discards stale async responses', async () => {
    const onClose = vi.fn();
    const onScopeRevoked = vi.fn();
    const propsA = defaultProps({ onClose, onScopeRevoked });
    let tree = await renderAndSettle(propsA);

    const input = findByType(tree, stubs.TextInput)[0]!;
    (input.props as { onChangeText: (v: string) => void }).onChangeText('thanh toan');
    tree = await renderAndSettle(propsA);

    // 1. Mid-flight epoch bump discards late response and suppresses onKernelError
    const d1 = createDeferred<{ ok: true; value: { rows: DecisionRegisterRow[]; hasMore: false; series: []; deals: []; projects: []; dealOptions: []; projectOptions: [] } }>();
    const d2 = createDeferred<{ ok: false; reason: 'network' }>();
    const d3 = createDeferred<{ ok: true; value: { hits: MeetingSearchHit[]; hasMore: false; capped: false } }>();
    let capturedOnKernelError: ((err: unknown) => void) | undefined;

    actionsMock.loadDecisionRegister.mockImplementationOnce(
      (deps: { onKernelError?: (err: unknown) => void }) => {
        capturedOnKernelError = deps.onKernelError;
        return d1.promise;
      },
    );
    actionsMock.loadOpenActionItems.mockReturnValueOnce(d2.promise);
    actionsMock.searchMeetingTranscripts.mockReturnValueOnce(d3.promise);

    const submitBtn = findByType(tree, stubs.PrimaryButton)[0]!;
    (submitBtn.props as { onPress: () => void }).onPress();
    tree = await renderAndSettle(propsA);

    runtimeHarness.epoch += 1;
    capturedOnKernelError?.(new Error('stale-401'));
    expect(runtimeHarness.reportKernelError).not.toHaveBeenCalled();

    d1.resolve({
      ok: true,
      value: {
        rows: [
          {
            meetingId: MEETING_2,
            meetingTitle: 'Stale org meeting',
            heldAt: '2026-12-22T09:00:00Z',
            heldOn: '2026-12-22',
            seriesId: null,
            position: 1,
            text: 'Stale decision should never appear',
          },
        ],
        hasMore: false,
        series: [],
        deals: [],
        projects: [],
        dealOptions: [],
        projectOptions: [],
      },
    });
    d2.resolve({ ok: false, reason: 'network' });
    d3.resolve({ ok: true, value: { hits: [], hasMore: false, capped: false } });
    await flushMicrotasks(6);
    tree = await renderAndSettle(propsA);
    expect(findTexts(tree)).not.toContain('Stale decision should never appear');

    // 2. Sign-out via session.subscribe immediately clears and closes modal
    runtimeHarness.sessionState = { status: 'signed-out', notice: null };
    notifySessionListeners();
    tree = await renderAndSettle(propsA);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 3. Re-activate and switch orgSlug -> immediately clears and closes
    runtimeHarness.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B };
    await renderAndSettle({ ...propsA, orgSlug: ORG_B });
    expect(onClose).toHaveBeenCalledTimes(2);

    // 4. Fresh mount: auth revocation triggers onScopeRevoked + closes
    unmountModal();
    resetHarness();
    const onCloseRev = vi.fn();
    const onRev = vi.fn();
    const propsRev = defaultProps({ onClose: onCloseRev, onScopeRevoked: onRev });
    tree = await renderAndSettle(propsRev);
    const revInput = findByType(tree, stubs.TextInput)[0]!;
    (revInput.props as { onChangeText: (v: string) => void }).onChangeText('thanh toan');
    tree = await renderAndSettle(propsRev);
    actionsMock.loadDecisionRegister.mockResolvedValueOnce({ ok: false, reason: 'auth' });
    actionsMock.loadOpenActionItems.mockResolvedValueOnce({ ok: false, reason: 'auth' });
    actionsMock.searchMeetingTranscripts.mockResolvedValueOnce({ ok: false, reason: 'auth' });
    const revSubmit = findByType(tree, stubs.PrimaryButton)[0]!;
    (revSubmit.props as { onPress: () => void }).onPress();
    await flushMicrotasks(6);
    expect(onRev).toHaveBeenCalledWith('auth');
    expect(onCloseRev).toHaveBeenCalledTimes(1);
    // 5. Editing query to a new non-empty string invalidates in-flight request & clears stale partial error banner
    unmountModal();
    resetHarness();
    const propsEdit = defaultProps();
    tree = await renderAndSettle(propsEdit);
    const editInput = findByType(tree, stubs.TextInput)[0]!;
    (editInput.props as { onChangeText: (v: string) => void }).onChangeText('thanh toan');
    tree = await renderAndSettle(propsEdit);

    const slowD1 = createDeferred<{ ok: false; reason: 'network' }>();
    const slowD2 = createDeferred<{ ok: false; reason: 'network' }>();
    const slowD3 = createDeferred<{ ok: false; reason: 'network' }>();
    actionsMock.loadDecisionRegister.mockReturnValueOnce(slowD1.promise);
    actionsMock.loadOpenActionItems.mockReturnValueOnce(slowD2.promise);
    actionsMock.searchMeetingTranscripts.mockReturnValueOnce(slowD3.promise);

    const editSubmit = findByType(tree, stubs.PrimaryButton)[0]!;
    (editSubmit.props as { onPress: () => void }).onPress();
    tree = await renderAndSettle(propsEdit);

    // Edit to another non-empty query before slow request resolves
    const editInput2 = findByType(tree, stubs.TextInput)[0]!;
    (editInput2.props as { onChangeText: (v: string) => void }).onChangeText('dat coc');
    tree = await renderAndSettle(propsEdit);

    slowD1.resolve({ ok: false, reason: 'network' });
    slowD2.resolve({ ok: false, reason: 'network' });
    slowD3.resolve({ ok: false, reason: 'network' });
    await flushMicrotasks(6);
    tree = await renderAndSettle(propsEdit);
    expect(findTexts(tree)).not.toContain(
      copy.partialErrorBanner(
        [copy.sourceNames.decisions, copy.sourceNames.actions, copy.sourceNames.quotes].join(', '),
      ),
    );

    // 6. Fail-closed render when session boundUserId is null/mismatched at open
    unmountModal();
    resetHarness();
    runtimeHarness.boundUserId = null;
    const onCloseUnbound = vi.fn();
    const unboundTree = await renderAndSettle(defaultProps({ onClose: onCloseUnbound }));
    expect(unboundTree).toBeNull();
    expect(onCloseUnbound).toHaveBeenCalledTimes(1);

    // 7. Unexpected loader rejection is caught gracefully, surfaces error banner, and clears busy state
    unmountModal();
    resetHarness();
    const propsReject = defaultProps();
    tree = await renderAndSettle(propsReject);
    const rejInput = findByType(tree, stubs.TextInput)[0]!;
    (rejInput.props as { onChangeText: (v: string) => void }).onChangeText('thanh toan');
    tree = await renderAndSettle(propsReject);

    const boom = new Error('unexpected transport failure');
    actionsMock.loadDecisionRegister.mockRejectedValueOnce(boom);
    actionsMock.loadOpenActionItems.mockResolvedValueOnce({
      ok: true,
      value: { result: { rows: [], hasMore: false } },
    });
    actionsMock.searchMeetingTranscripts.mockResolvedValueOnce({
      ok: true,
      value: { hits: [] },
    });

    const rejSubmit = findByType(tree, stubs.PrimaryButton)[0]!;
    (rejSubmit.props as { onPress: () => void }).onPress();
    await flushMicrotasks(8);
    tree = await renderAndSettle(propsReject);

    expect(runtimeHarness.reportKernelError).toHaveBeenCalledWith(boom);
    expect(findTexts(tree)).toContain(
      copy.partialErrorBanner(
        [copy.sourceNames.decisions, copy.sourceNames.actions, copy.sourceNames.quotes].join(', '),
      ),
    );
    const rejSubmitAfter = findByType(tree, stubs.PrimaryButton)[0]!;
    expect((rejSubmitAfter.props as { busy?: boolean }).busy).toBe(false);
  });

  it('wires MeetingsListScreen to smart chips, grouping rows, and QuickKnowledgeSearchModal with viewer/blocked guard', () => {
    const src = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'meetings', 'MeetingsListScreen.tsx'),
      'utf8',
    );
    expect(src).toContain("from './hub-smart-views-model.ts'");
    expect(src).toContain("from './QuickKnowledgeSearchModal.tsx'");
    expect(src).toContain('computeMobileSmartChipCounts(displayedItems, hubNowMs)');
    expect(src).toContain('filterMeetingsByMobileSmartChip(displayedItems, smartChip, hubNowMs)');
    expect(src).toContain('buildMobileMeetingListRows(filteredDisplayedItems, groupBy, locale, hubNowMs)');
    expect(src).toContain("!isBlocked && role !== 'viewer'");
    expect(src).toContain('<QuickKnowledgeSearchModal');
  });
});
