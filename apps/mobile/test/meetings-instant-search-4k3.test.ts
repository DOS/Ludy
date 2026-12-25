// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive test suite for Initiative 4K-3 (issue #12970):
// Hermes-safe static guard, Vietnamese NFC/NFD/d folding & <Text> highlight spans,
// canonical 5+1 marker parser, multi-tenant momentsSearchCache (chunking, TTL, future
// clock-skew, bounds, epoch fencing, sign-out/org-switch wipe), offline live-notes merge,
// QuickKnowledgeSearchModal offline fallback & 1-tap timestamp jump, and initialSeekSeconds resolution.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import type { CachedMeetingsSnapshot } from '../src/screens/meetings/cache.ts';
import {
  buildCachedMomentItemsFromHighlights,
  buildCachedMomentItemsFromNotes,
  buildCachedMomentItemsFromReel,
  buildHighlightedSnippetSpans,
  buildOnlineInstantHits,
  buildWindowedSnippet,
  filterInstantSearchHits,
  getMobileInstantSearchCopy,
  INSTANT_SEARCH_ONLINE_NOTES_MEETINGS_LIMIT,
  INSTANT_SEARCH_ONLINE_REEL_LIMIT,
  mergeInstantSearchHits,
  parseCanonicalMarkerLines,
  resolveInitialSeekJumpTarget,
  searchOfflineInstantHits,
  summarizeInstantSearchHits,
  type OnlineReelSearchItem,
} from '../src/screens/meetings/instant-search-model.ts';
import type { PersistedLiveRecordingNotes } from '../src/screens/meetings/live-notes-offline-store.ts';
import type {
  MeetingDetail,
  MeetingListItem,
  MeetingTranscriptSegment,
} from '../src/screens/meetings/model.ts';
import {
  bindMomentsSearchCacheSessionWipe,
  createMomentsSearchCache,
  MOMENTS_SEARCH_CACHE_MAX_CHUNK_BYTES,
  MOMENTS_SEARCH_CACHE_MAX_CHUNKS,
  MOMENTS_SEARCH_CACHE_MAX_FUTURE_SKEW_MS,
  MOMENTS_SEARCH_CACHE_MAX_ITEMS,
  MOMENTS_SEARCH_CACHE_MAX_MEETINGS,
  MOMENTS_SEARCH_CACHE_TTL_MS,
  registerMomentsSearchCache,
  type CachedMomentItem,
} from '../src/screens/meetings/moments-search-cache.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const encoder = new TextEncoder();

const SERVER_A = 'https://a.example.test';
const SERVER_B = 'https://b.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';
const MEETING_1 = '33333333-3333-4333-8333-333333333333';
const MEETING_2 = '44444444-4444-4444-8444-444444444444';
const SEG_1 = '99999999-9999-4999-8999-999999999901';
const SEG_2 = '99999999-9999-4999-8999-999999999902';
const SEG_3 = '99999999-9999-4999-8999-999999999903';

function createMemoryKeyValue(): {
  kv: KeyValue;
  map: Map<string, string>;
} {
  const map = new Map<string, string>();
  const kv: KeyValue = {
    get: async (key) => map.get(key) ?? null,
    set: async (key, value) => {
      map.set(key, value);
    },
    remove: async (key) => {
      map.delete(key);
    },
  };
  return { kv, map };
}

function makeUuid(n: number): string {
  const hex = String(n).padStart(12, '0');
  return `aaaaaaaa-aaaa-4aaa-8aaa-${hex}`;
}

function makeMeeting(id: string, title: string, recorderUserId = USER_1): MeetingListItem {
  return {
    id,
    title,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId,
    startedAt: '2026-12-23T09:00:00.000Z',
    endedAt: '2026-12-23T09:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: true,
    summaryTemplate: 'general',
    place: 'Phòng họp 1',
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
    isRecorder: true,
    minutesTemplate: null,
  };
}

function makeSegments(): MeetingTranscriptSegment[] {
  return [
    {
      id: SEG_1,
      stage: 'published',
      startSeconds: 15,
      endSeconds: 40,
      speakerLabel: 'Anh Nam',
      text: 'Xin chào mọi người, hôm nay chốt tiến độ dự án.',
      corrected: false,
      source: 'ludy',
    },
    {
      id: SEG_2,
      stage: 'published',
      startSeconds: 85,
      endSeconds: 115,
      speakerLabel: 'Chị Lan',
      text: 'Đơn giá đợt 2 là 45 triệu đồng, thanh toán trước 30/12.',
      corrected: false,
      source: 'ludy',
    },
    {
      id: SEG_3,
      stage: 'draft',
      startSeconds: 120,
      endSeconds: 140,
      speakerLabel: 'Anh Nam',
      text: 'Đoạn nháp chưa duyệt không được lưu vào cache.',
      corrected: false,
      source: 'ludy',
    },
  ];
}

// --- Modal rendering harness for 4K-3 UI & offline fallback tests ---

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

const sessionListeners = vi.hoisted(() => new Set<() => void>());
const mockListReel = vi.hoisted(() => vi.fn());
const mockNotesGet = vi.hoisted(() => vi.fn());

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

const stubs = vi.hoisted(() => ({
  ActivityIndicator: (props: Record<string, unknown>) => props,
  Modal: (props: Record<string, unknown>) => props,
  Pressable: (props: Record<string, unknown>) => props,
  ScrollView: (props: Record<string, unknown>) => props,
  Text: (props: Record<string, unknown>) => props,
  TextInput: (props: Record<string, unknown>) => props,
  View: (props: Record<string, unknown>) => props,
  Badge: (props: Record<string, unknown>) => props,
  Banner: (props: Record<string, unknown>) => props,
  Body: (props: Record<string, unknown>) => props,
  ChoiceChip: (props: Record<string, unknown>) => props,
  PrimaryButton: (props: Record<string, unknown>) => props,
  SecondaryButton: (props: Record<string, unknown>) => props,
  Title: (props: Record<string, unknown>) => props,
}));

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
  clientFor: () => ({
    meetings: {
      highlight: {
        listReel: (...args: unknown[]) => mockListReel(...args),
      },
      results: {
        notesGet: (...args: unknown[]) => mockNotesGet(...args),
      },
    },
  }),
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

function resetModalHarness() {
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
  mockListReel.mockReset();
  mockNotesGet.mockReset();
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

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function renderAndSettle(props: QuickKnowledgeSearchModalProps): Promise<ReactNode> {
  let tree = renderOnce(props);
  for (let i = 0; i < 6; i += 1) {
    flushEffects();
    await flushMicrotasks(6);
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

describe('Initiative 4K-3 static Hermes-safety, policy, and wiring guards (#12970)', () => {
  const newAndEditedFiles = [
    'src/screens/meetings/moments-search-cache.ts',
    'src/screens/meetings/instant-search-model.ts',
    'src/screens/meetings/QuickKnowledgeSearchModal.tsx',
    'src/screens/meetings/MeetingsListScreen.tsx',
    'src/screens/meetings/MeetingDetailScreen.tsx',
    'src/runtime.ts',
  ] as const;

  const forbiddenHermesTokens = [
    `\\${'p'}{`,
    `\\${'P'}{`,
    `(?<${'='}`,
    `(?<${'!'}`,
  ] as const;

  it('enforces SPDX header, zero Hermes-unsafe regex tokens, zero em dashes, zero kernel-contract imports, and Vy-only compliance', () => {
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const relPath of newAndEditedFiles) {
      const src = readFileSync(join(MOBILE_ROOT, relPath), 'utf8');
      expect(src.split('\n')[0], `${relPath} SPDX header`).toBe(
        '// SPDX-License-Identifier: AGPL-3.0-only',
      );
      for (const token of forbiddenHermesTokens) {
        expect(src, `${relPath} must not contain Hermes-unsafe token ${token}`).not.toContain(token);
      }
      expect(src, `${relPath} must not contain em dash`).not.toContain('\u2014');
      expect(src, `${relPath} must not import kernel-contract`).not.toContain(forbiddenContract);
      expect(src, `${relPath} must not add coworker chat trigger`).not.toMatch(
        /Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/,
      );
    }
  });

  it('wires momentsSearchCache in runtime.ts and initialSeekSeconds across MeetingsListScreen and MeetingDetailScreen', () => {
    const runtimeSrc = readFileSync(join(MOBILE_ROOT, 'src/runtime.ts'), 'utf8');
    expect(runtimeSrc).toContain('createMomentsSearchCache(secureKeyValue)');
    expect(runtimeSrc).toContain('registerMomentsSearchCache(momentsSearchCache)');
    expect(runtimeSrc).toContain('bindMomentsSearchCacheSessionWipe(session, momentsSearchCache)');
    expect(runtimeSrc).toContain('momentsSearchCache.clearScope(params)');
    expect(runtimeSrc).toContain('momentsSearchCache.clear()');

    const listSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingsListScreen.tsx'),
      'utf8',
    );
    expect(listSrc).toContain('initialSeekSeconds={selectedSeekSeconds}');
    expect(listSrc).toContain('targetSeekSeconds?: number | null');

    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );
    expect(detailSrc).toContain('initialSeekSeconds?: number | null');
    expect(detailSrc).toContain('resolveInitialSeekJumpTarget');
    expect(detailSrc).toContain('activeAudioPort');
    expect(detailSrc).toContain('upsertMeetingHighlights');
    expect(detailSrc).toContain('upsertMeetingMarkers');
  });
});

describe('Vietnamese NFC/NFD/d folding and <Text> snippet highlight spans (#12970)', () => {
  it('highlights Vietnamese NFC, NFD, and đ/Đ matches as <Text> spans without raw HTML', () => {
    const nfdText = 'Đơn giá đặt cọc thanh toán trước 30/12'.normalize('NFD');
    const spans = buildHighlightedSnippetSpans(nfdText, 'don gia dat coc');
    expect(spans.length).toBeGreaterThan(1);
    const matchedTexts = spans.filter((s) => s.matched).map((s) => s.text);
    expect(matchedTexts.join(' ').toLowerCase()).toContain('đơn');
    expect(matchedTexts.join(' ').toLowerCase()).toContain('cọc');
    // Reconstructed text equals NFC normalized input and contains zero raw HTML
    const joined = spans.map((s) => s.text).join('');
    expect(joined).toBe('Đơn giá đặt cọc thanh toán trước 30/12');
    expect(joined).not.toContain('<mark');
    expect(joined).not.toContain('</mark>');
  });

  it('builds a bounded windowed snippet around a late match without breaking UTF-16 surrogates', () => {
    const prefix = 'Nội dung mở đầu rất dài '.repeat(12);
    const body = `${prefix}chốt chiết khấu đặc biệt 15% cho khách hàng VIP 👍 cuối kỳ.`;
    const snippet = buildWindowedSnippet(body, 'chiet khau', 120);
    expect(snippet.length).toBeLessThanOrEqual(126);
    expect(snippet).toContain('chiết khấu');
    expect(snippet.startsWith('...')).toBe(true);
  });
});

describe('Canonical 5+1 marker parser, filtering, and counts (#12970)', () => {
  it('parses VI and EN canonical 5+1 marker lines in linear O(n) time and skips invalid lines', () => {
    const notesBody = [
      'Ghi chú tự do không có timestamp',
      '[00:45] [Quyết định] Chốt triển khai giai đoạn 1',
      '[02:10] [Giá/Chốt] Đơn giá 45 triệu đồng chưa VAT',
      '[03:15] [Việc cần làm] Minh gửi hợp đồng trước thứ Sáu',
      '[05:00] [Rủi ro] Thiếu hàng tồn kho đợt Tết',
      '[06:30] [Câu hỏi] Khách có cần xuất hóa đơn tách đợt không?',
      '[07:05] [Quan trọng] Khách ưu tiên giao tại kho Bình Dương',
      '[08:20] ★ Đánh dấu nhanh không có nhãn',
      '[1:02:05] [Pricing/Deal] Renewal discount 10%',
      '[10:00] [Risk] Delay from carrier',
      '[11:00] [Question] Need legal sign-off?',
      '[12:00] - [ ] Gửi biên bản họp',
      '[01:60] [Quyết định] Invalid second skipped',
    ].join('\n');

    const parsed = parseCanonicalMarkerLines(notesBody);
    expect(parsed).toHaveLength(11);
    expect(parsed.map((p) => [p.startSeconds, p.category])).toEqual([
      [45, 'decision'],
      [130, 'pricing'],
      [195, 'action'],
      [300, 'risk'],
      [390, 'question'],
      [425, 'important'],
      [500, 'important'],
      [3725, 'pricing'],
      [600, 'risk'],
      [660, 'question'],
      [720, 'action'],
    ]);
    expect(parsed[0]?.text).toBe('Chốt triển khai giai đoạn 1');
    expect(parsed[1]?.text).toBe('Đơn giá 45 triệu đồng chưa VAT');
  });

  it('computes marker chip counts, source tab counts, and combined filtering cleanly', () => {
    const m1 = makeMeeting(MEETING_1, 'Họp báo giá quý 4');
    const cachedMarkers = buildCachedMomentItemsFromNotes({
      meetingId: MEETING_1,
      meetingTitle: m1.title,
      heldAt: m1.startedAt ?? '',
      notesBody: [
        '[01:00] [Quyết định] Chốt báo giá khách hàng Alpha',
        '[02:00] [Giá/Chốt] Báo giá 50 triệu sau chiết khấu',
        '[03:00] [Rủi ro] Rủi ro trễ báo giá từ nhà cung cấp',
        '[04:00] [Câu hỏi] Báo giá đã gồm vận chuyển chưa?',
      ].join('\n'),
      cachedAt: Date.now(),
    });

    const hits = searchOfflineInstantHits({
      query: 'bao gia',
      meetings: [m1],
      cachedSnapshot: null,
      momentsSnapshot: {
        v: 1,
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_1,
        savedAt: Date.now(),
        meetings: {
          [MEETING_1]: {
            meetingId: MEETING_1,
            meetingTitle: m1.title,
            heldAt: m1.startedAt ?? '',
            updatedAt: Date.now(),
            highlightsUpdatedAt: null,
            notesUpdatedAt: Date.now(),
            items: cachedMarkers,
          },
        },
      },
      expectedScope: { serverUrl: SERVER_A, orgSlug: ORG_A, userId: USER_1 },
      locale: 'vi',
    });

    const counts = summarizeInstantSearchHits(hits);
    expect(counts.total).toBe(5); // 4 markers + 1 meeting title match
    expect(counts.sources.moments).toBe(4);
    expect(counts.sources.meetings).toBe(1);
    expect(counts.markers.decision).toBe(1);
    expect(counts.markers.pricing).toBe(1);
    expect(counts.markers.risk).toBe(1);
    expect(counts.markers.question).toBe(1);

    const pricingOnly = filterInstantSearchHits(hits, {
      markerFilter: 'pricing',
      sourceTab: 'moments',
    });
    expect(pricingOnly).toHaveLength(1);
    expect(pricingOnly[0]?.startSeconds).toBe(120);
  });

  it('excludes draft transcript segments from cached highlight items (ADR-0047)', () => {
    const items = buildCachedMomentItemsFromHighlights({
      meetingId: MEETING_1,
      meetingTitle: 'Họp triển khai',
      heldAt: '2026-12-23T09:00:00Z',
      highlights: [
        { id: 'hl-pub', startSeconds: 80, endSeconds: 120, mine: true, markedBy: 'Lan' },
        { id: 'hl-draft', startSeconds: 120, endSeconds: 140, mine: true, markedBy: 'Nam' },
      ],
      segments: makeSegments(),
      cachedAt: Date.now(),
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe('hl-pub');
    expect(items[0]?.text).toContain('45 triệu đồng');
  });
});

describe('Multi-tenant momentsSearchCache: chunking, TTL, bounds, fencing, and session wipe (#12970)', () => {
  it('stores chunks <= 1600 UTF-8 bytes, enforces max 30 meetings / 120 items, and isolates tenants', async () => {
    const { kv, map } = createMemoryKeyValue();
    const cache = createMomentsSearchCache(kv);
    const now = 1_766_600_000_000;

    // Upsert 35 meetings x 5 items each = 175 items -> must bound to <= 30 meetings and <= 120 items
    for (let m = 1; m <= 35; m += 1) {
      const mId = makeUuid(m);
      const items: CachedMomentItem[] = Array.from({ length: 5 }, (_, idx) => ({
        id: `m-${m}-${idx}`,
        source: 'marker',
        category: idx % 2 === 0 ? 'decision' : 'pricing',
        meetingId: mId,
        meetingTitle: `Cuộc họp khách hàng số ${m} với tiếng Việt đầy đủ dấu`,
        heldAt: '2026-12-23T09:00:00Z',
        startSeconds: (idx + 1) * 30,
        endSeconds: null,
        text: `Chốt phương án thanh toán đợt ${idx + 1} cho hợp đồng ${m} giá trị 50 triệu đồng.`,
        speakerOrAuthor: 'Minh',
        segmentId: null,
        mine: true,
        cachedAt: now + m * 1000,
      }));
      await cache.upsertMeetingMarkers({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_1,
        savedAt: now + m * 1000,
        meetingId: mId,
        meetingTitle: `Cuộc họp ${m}`,
        heldAt: '2026-12-23T09:00:00Z',
        items,
      });
    }

    // Verify chunk size & chunk count limits across raw KeyValue store
    const chunkEntries = [...map.entries()].filter(([k]) =>
      k.startsWith('ludy.meetings.momentsSearch.v1.'),
    );
    expect(chunkEntries.length).toBeGreaterThan(0);
    expect(chunkEntries.length).toBeLessThanOrEqual(MOMENTS_SEARCH_CACHE_MAX_CHUNKS);
    for (const [, val] of chunkEntries) {
      expect(encoder.encode(val).length).toBeLessThanOrEqual(MOMENTS_SEARCH_CACHE_MAX_CHUNK_BYTES);
    }

    const loaded = await cache.load(SERVER_A, ORG_A, USER_1, { now: now + 60_000 });
    expect(loaded).not.toBeNull();
    const meetingBuckets = Object.values(loaded!.meetings);
    expect(meetingBuckets.length).toBeLessThanOrEqual(MOMENTS_SEARCH_CACHE_MAX_MEETINGS);
    const totalItems = meetingBuckets.reduce((sum, b) => sum + b.items.length, 0);
    expect(totalItems).toBeLessThanOrEqual(MOMENTS_SEARCH_CACHE_MAX_ITEMS);

    // Cross-tenant / cross-user / cross-server isolation returns null
    expect(await cache.load(SERVER_A, ORG_B, USER_1, { now: now + 60_000 })).toBeNull();
    expect(await cache.load(SERVER_A, ORG_A, USER_2, { now: now + 60_000 })).toBeNull();
    expect(await cache.load(SERVER_B, ORG_A, USER_1, { now: now + 60_000 })).toBeNull();
  });

  it('expires snapshots after 7-day TTL and on >5m future clock skew, and preserves highlights alongside markers', async () => {
    const { kv, map } = createMemoryKeyValue();
    const cache = createMomentsSearchCache(kv);
    const t0 = 1_766_600_000_000;

    await cache.upsertMeetingHighlights({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: t0,
      meetingId: MEETING_1,
      meetingTitle: 'Họp Alpha',
      items: [
        {
          id: 'hl-1',
          source: 'highlight',
          category: 'important',
          meetingId: MEETING_1,
          meetingTitle: 'Họp Alpha',
          heldAt: '2026-12-23T09:00:00Z',
          startSeconds: 50,
          endSeconds: 70,
          text: 'Điểm nổi bật về tiến độ',
          speakerOrAuthor: 'Lan',
          segmentId: SEG_1,
          mine: true,
          cachedAt: t0,
        },
      ],
    });

    await cache.upsertMeetingMarkers({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: t0 + 1000,
      meetingId: MEETING_1,
      meetingTitle: 'Họp Alpha',
      items: [
        {
          id: 'mk-1',
          source: 'marker',
          category: 'decision',
          meetingId: MEETING_1,
          meetingTitle: 'Họp Alpha',
          heldAt: '2026-12-23T09:00:00Z',
          startSeconds: 90,
          endSeconds: null,
          text: 'Chốt giá 40 triệu',
          speakerOrAuthor: '',
          segmentId: null,
          mine: true,
          cachedAt: t0 + 1000,
        },
      ],
    });

    const both = await cache.load(SERVER_A, ORG_A, USER_1, { now: t0 + 2000 });
    expect(both?.meetings[MEETING_1]?.items).toHaveLength(2);

    // Future clock skew (> 5m in future) auto-wipes
    const futureSkewed = await cache.load(SERVER_A, ORG_A, USER_1, {
      now: t0 - MOMENTS_SEARCH_CACHE_MAX_FUTURE_SKEW_MS - 10_000,
    });
    expect(futureSkewed).toBeNull();
    expect(map.size).toBe(0);

    // Re-seed and test 7-day TTL expiry
    await cache.upsertMeetingMarkers({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: t0,
      meetingId: MEETING_1,
      meetingTitle: 'Họp Alpha',
      items: [
        {
          id: 'mk-2',
          source: 'marker',
          category: 'risk',
          meetingId: MEETING_1,
          meetingTitle: 'Họp Alpha',
          heldAt: '2026-12-23T09:00:00Z',
          startSeconds: 120,
          endSeconds: null,
          text: 'Rủi ro giao hàng trễ',
          speakerOrAuthor: '',
          segmentId: null,
          mine: true,
          cachedAt: t0,
        },
      ],
    });
    expect(
      await cache.load(SERVER_A, ORG_A, USER_1, { now: t0 + MOMENTS_SEARCH_CACHE_TTL_MS + 1 }),
    ).toBeNull();
    expect(map.size).toBe(0);
  });

  it('wipes completely on sign-out, org switch, user switch, and fences stale epoch writes', async () => {
    const { kv, map } = createMemoryKeyValue();
    const cache = createMomentsSearchCache(kv);
    const t0 = 1_766_600_000_000;

    let currentState: SessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A };
    let currentUser: string | null = USER_1;
    const listeners = new Set<() => void>();
    const emit = () => {
      for (const fn of listeners) fn();
    };

    const unsub = bindMomentsSearchCacheSessionWipe(
      {
        state: () => currentState,
        boundUserId: () => currentUser,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
      cache,
    );

    const seed = async () => {
      await cache.upsertMeetingMarkers({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_1,
        savedAt: t0,
        meetingId: MEETING_1,
        meetingTitle: 'Họp Alpha',
        items: [
          {
            id: 'mk-seed',
            source: 'marker',
            category: 'decision',
            meetingId: MEETING_1,
            meetingTitle: 'Họp Alpha',
            heldAt: '2026-12-23T09:00:00Z',
            startSeconds: 10,
            endSeconds: null,
            text: 'Chốt kế hoạch',
            speakerOrAuthor: '',
            segmentId: null,
            mine: true,
            cachedAt: t0,
          },
        ],
      });
    };

    // 1. Org switch wipes
    await seed();
    expect(map.size).toBeGreaterThan(0);
    currentState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B };
    emit();
    await flushMicrotasks(6);
    expect(map.size).toBe(0);

    // 2. Sign-out wipes
    currentState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A };
    await seed();
    expect(map.size).toBeGreaterThan(0);
    currentState = { status: 'signed-out', notice: null };
    emit();
    await flushMicrotasks(6);
    expect(map.size).toBe(0);

    // 3. Stale expectedEpoch write is rejected
    const staleEpoch = cache.epoch();
    await cache.clear();
    const res = await cache.upsertMeetingMarkers({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: t0,
      meetingId: MEETING_1,
      meetingTitle: 'Họp Alpha',
      expectedEpoch: staleEpoch,
      items: [
        {
          id: 'mk-stale',
          source: 'marker',
          category: 'decision',
          meetingId: MEETING_1,
          meetingTitle: 'Họp Alpha',
          heldAt: '2026-12-23T09:00:00Z',
          startSeconds: 10,
          endSeconds: null,
          text: 'Should not write',
          speakerOrAuthor: '',
          segmentId: null,
          mine: true,
          cachedAt: t0,
        },
      ],
    });
    expect(res).toBeNull();
    expect(map.size).toBe(0);

    // 4. User switch wipes
    currentState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A };
    currentUser = USER_1;
    emit();
    await seed();
    expect(map.size).toBeGreaterThan(0);
    currentUser = USER_2;
    emit();
    await flushMicrotasks(6);
    expect(map.size).toBe(0);

    unsub();
  });
});

describe('Offline live recording notes merge & initialSeekSeconds resolution (#12970)', () => {
  it('merges active offline live recording notes with cached moments and rejects cross-tenant snapshots', () => {
    const liveDraft: PersistedLiveRecordingNotes = {
      startedAtMs: 1_766_600_000_000,
      title: 'Họp khách hàng Beta đang ghi',
      pendingNotes: [
        { elapsedSeconds: 95, text: '[Giá/Chốt] Thống nhất đơn giá chiết khấu 12%' },
      ],
      draftText: 'Cần xác nhận lại lịch giao hàng đợt 1',
      updatedAtMs: 1_766_600_095_000,
    };

    const hits = searchOfflineInstantHits({
      query: 'chiet khau',
      meetings: [],
      cachedSnapshot: null,
      momentsSnapshot: {
        v: 1,
        serverUrl: SERVER_A,
        orgSlug: ORG_B, // wrong org -> must be ignored!
        userId: USER_1,
        savedAt: Date.now(),
        meetings: {
          [MEETING_2]: {
            meetingId: MEETING_2,
            meetingTitle: 'Secret Org B',
            heldAt: '2026-12-23T09:00:00Z',
            updatedAt: Date.now(),
            highlightsUpdatedAt: null,
            notesUpdatedAt: Date.now(),
            items: [
              {
                id: 'secret-1',
                source: 'marker',
                category: 'pricing',
                meetingId: MEETING_2,
                meetingTitle: 'Secret Org B',
                heldAt: '2026-12-23T09:00:00Z',
                startSeconds: 30,
                endSeconds: null,
                text: 'Bí mật chiết khấu 50% của Org B',
                speakerOrAuthor: '',
                segmentId: null,
                mine: true,
                cachedAt: Date.now(),
              },
            ],
          },
        },
      },
      liveNotesDraft: liveDraft,
      expectedScope: { serverUrl: SERVER_A, orgSlug: ORG_A, userId: USER_1 },
      locale: 'vi',
    });

    expect(hits).toHaveLength(1);
    expect(hits[0]?.isLiveRecording).toBe(true);
    expect(hits[0]?.markerCategory).toBe('pricing');
    expect(hits[0]?.startSeconds).toBe(95);
    expect(hits.some((h) => h.meetingTitle === 'Secret Org B')).toBe(false);
  });

  it('resolves initialSeekSeconds to exact segment, active segment, or closest fallback cleanly', () => {
    const segments = makeSegments().slice(0, 2);

    // 1. Explicit segmentId + seekSeconds
    const exact = resolveInitialSeekJumpTarget({
      initialSegmentId: SEG_2,
      initialSeekSeconds: 92,
      segments,
    });
    expect(exact).toEqual({
      shouldOpenTranscript: true,
      segmentId: SEG_2,
      targetSeconds: 92,
    });

    // 2. Only initialSeekSeconds inside SEG_2 range (85..115)
    const byTime = resolveInitialSeekJumpTarget({
      initialSegmentId: null,
      initialSeekSeconds: 100,
      segments,
    });
    expect(byTime).toEqual({
      shouldOpenTranscript: true,
      segmentId: SEG_2,
      targetSeconds: 100,
    });

    // 3. initialSeekSeconds before first segment -> nearest segment fallback
    const beforeFirst = resolveInitialSeekJumpTarget({
      initialSegmentId: null,
      initialSeekSeconds: 3,
      segments,
    });
    expect(beforeFirst).toEqual({
      shouldOpenTranscript: true,
      segmentId: SEG_1,
      targetSeconds: 3,
    });

    // 4. Offline / empty transcript still opens transcript tab and preserves targetSeconds
    const emptySegs = resolveInitialSeekJumpTarget({
      initialSegmentId: null,
      initialSeekSeconds: 75,
      segments: [],
    });
    expect(emptySegs).toEqual({
      shouldOpenTranscript: true,
      segmentId: null,
      targetSeconds: 75,
    });

    // 5. Invalid/negative seekSeconds does not open transcript tab
    const invalid = resolveInitialSeekJumpTarget({
      initialSegmentId: null,
      initialSeekSeconds: -5,
      segments,
    });
    expect(invalid).toEqual({
      shouldOpenTranscript: false,
      segmentId: null,
      targetSeconds: null,
    });
  });

  it('merges online reel + recorder notes with offline hits cleanly (online overrides offline)', () => {
    const offline = searchOfflineInstantHits({
      query: 'hop dong',
      meetings: [makeMeeting(MEETING_1, 'Họp hợp đồng')],
      cachedSnapshot: null,
      momentsSnapshot: null,
      expectedScope: { serverUrl: SERVER_A, orgSlug: ORG_A, userId: USER_1 },
      locale: 'vi',
    });
    const reelItems: OnlineReelSearchItem[] = [
      {
        highlightId: 'hl-reel-1',
        meetingId: MEETING_2,
        meetingTitle: 'Họp pháp chế',
        heldAt: '2026-12-24T08:00:00Z',
        startSeconds: 145,
        clipEndSeconds: 170,
        captionSegments: [
          {
            startSeconds: 145,
            endSeconds: 165,
            speakerLabel: 'Tuấn',
            text: 'Điều khoản phạt chậm hợp đồng là 2%',
          },
        ],
      },
    ];
    const online = buildOnlineInstantHits(
      {
        reelItems,
        recorderNotes: [
          {
            meetingId: MEETING_2,
            meetingTitle: 'Họp pháp chế',
            heldAt: '2026-12-24T08:00:00Z',
            body: '[03:30] [Rủi ro] Rủi ro điều khoản hợp đồng chưa ký phụ lục',
          },
        ],
      },
      'hop dong',
      'vi',
    );
    const merged = mergeInstantSearchHits(offline, online);
    expect(merged.some((h) => h.sourceKind === 'moment' && h.startSeconds === 145)).toBe(true);
    expect(
      merged.some(
        (h) => h.sourceKind === 'moment' && h.markerCategory === 'risk' && h.startSeconds === 210,
      ),
    ).toBe(true);
  });
});

describe('QuickKnowledgeSearchModal 4K-3 offline fallback, highlight spans, and 1-tap seek jump (#12970)', () => {
  beforeEach(() => {
    resetModalHarness();
    registerMomentsSearchCache(null);
  });

  afterEach(() => {
    registerMomentsSearchCache(null);
  });

  it('shows exact offline banner, saved-on-device badge, highlighted <Text> spans, and 1-tap seekSeconds from momentsSearchCache', async () => {
    const { kv } = createMemoryKeyValue();
    const momentsCache = createMomentsSearchCache(kv);
    registerMomentsSearchCache(momentsCache);

    await momentsCache.upsertMeetingMarkers({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: Date.now(),
      meetingId: MEETING_1,
      meetingTitle: 'Họp báo giá Alpha',
      heldAt: '2026-12-23T09:00:00Z',
      items: [
        {
          id: 'mk-price-1',
          source: 'marker',
          category: 'pricing',
          meetingId: MEETING_1,
          meetingTitle: 'Họp báo giá Alpha',
          heldAt: '2026-12-23T09:00:00Z',
          startSeconds: 135,
          endSeconds: null,
          text: 'Chốt chiết khấu 15% cho đơn hàng quý 4',
          speakerOrAuthor: '',
          segmentId: null,
          mine: true,
          cachedAt: Date.now(),
        },
      ],
    });

    const onClose = vi.fn();
    const onOpenMeeting = vi.fn();
    const m1 = makeMeeting(MEETING_1, 'Họp báo giá Alpha');
    const cachedSnap: CachedMeetingsSnapshot = {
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
          results: null,
        },
      },
    };

    const props: QuickKnowledgeSearchModalProps = {
      visible: true,
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: true,
      isBlocked: false,
      meetings: [m1],
      cachedSnapshot: cachedSnap,
      onClose,
      onOpenMeeting,
    };

    let tree = await renderAndSettle(props);
    const input = findByType(tree, stubs.TextInput)[0]!;
    (input.props as { onChangeText: (v: string) => void }).onChangeText('chiet khau');
    tree = await renderAndSettle(props);

    const copyVi = getMobileInstantSearchCopy('vi');
    const bodies = findByType(tree, stubs.Body).map((el) => (el.props as { children?: unknown }).children);
    expect(bodies).toContain('Đang ngoại tuyến (tìm trong dữ liệu đã lưu)');

    const badges = findByType(tree, stubs.Badge).map((el) => (el.props as { label?: unknown }).label);
    expect(badges).toContain(copyVi.savedOnDeviceBadge);
    expect(badges).toContain('[02:15]');
    expect(badges).toContain('Giá/Chốt');

    // Highlighted child <Text> span carries warningBg + bold style
    const highlightedSpans = findByType(tree, stubs.Text).filter((el) => {
      const st = (el.props as { style?: { backgroundColor?: string; fontWeight?: string } }).style;
      return st?.backgroundColor === '#fef3c7' && st?.fontWeight === '700';
    });
    expect(highlightedSpans.length).toBeGreaterThan(0);

    // Filter to Giá/Chốt marker chip & tap card -> passes seekSeconds = 135
    const pricingChip = findByType(tree, stubs.ChoiceChip).find((el) =>
      String((el.props as { label?: string }).label).startsWith('Giá/Chốt'),
    );
    expect(pricingChip).toBeDefined();
    (pricingChip!.props as { onPress: () => void }).onPress();
    tree = await renderAndSettle(props);

    const cards = findByType(tree, stubs.Pressable);
    expect(cards).toHaveLength(1);
    (cards[0]!.props as { onPress: () => void }).onPress();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenMeeting).toHaveBeenCalledWith(MEETING_1, null, 'chiet khau', 135);
  });

  it('bounds online reel (30) and recorder notes (10) on explicit submit and falls back to offline banner on network error', async () => {
    const manyRecorderMeetings = Array.from({ length: 14 }, (_, i) =>
      makeMeeting(makeUuid(i + 1), `Họp recorder ${i + 1}`, USER_1),
    );
    actionsMock.loadDecisionRegister.mockResolvedValueOnce({ ok: false, reason: 'network' });
    actionsMock.loadOpenActionItems.mockResolvedValueOnce({ ok: false, reason: 'network' });
    actionsMock.searchMeetingTranscripts.mockResolvedValueOnce({ ok: false, reason: 'network' });
    mockListReel.mockResolvedValueOnce({ items: [] });
    mockNotesGet.mockResolvedValue({ meetingId: makeUuid(1), body: '', updatedAt: null });

    const props: QuickKnowledgeSearchModalProps = {
      visible: true,
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      role: 'member',
      locale: 'en',
      isReadOnly: false,
      isBlocked: false,
      meetings: manyRecorderMeetings,
      cachedSnapshot: null,
      onClose: vi.fn(),
      onOpenMeeting: vi.fn(),
    };

    let tree = await renderAndSettle(props);
    const input = findByType(tree, stubs.TextInput)[0]!;
    (input.props as { onChangeText: (v: string) => void }).onChangeText('recorder');
    tree = await renderAndSettle(props);

    const submit = findByType(tree, stubs.PrimaryButton)[0]!;
    (submit.props as { onPress: () => void }).onPress();
    await flushMicrotasks(10);
    tree = await renderAndSettle(props);

    expect(mockListReel).toHaveBeenCalledWith({
      mineOnly: false,
      limit: INSTANT_SEARCH_ONLINE_REEL_LIMIT,
    });
    expect(mockNotesGet).toHaveBeenCalledTimes(INSTANT_SEARCH_ONLINE_NOTES_MEETINGS_LIMIT);

    const bodies = findByType(tree, stubs.Body).map((el) => (el.props as { children?: unknown }).children);
    expect(bodies).toContain('Offline (searching saved data)');
  });

  it('preserves hydrated offline moments cache after pressing Clear and maps server meetingStartedAt/quote on reel items', async () => {
    const reelCached = buildCachedMomentItemsFromReel(
      [
        {
          highlightId: 'hl-contract-1',
          meetingId: MEETING_1,
          meetingTitle: 'Họp ký hợp đồng Q1',
          meetingStartedAt: '2026-12-22T09:00:00Z',
          startSeconds: 75,
          clipEndSeconds: 90,
          quote: 'Khách đồng ý điều khoản bảo hành 12 tháng',
          speakerLabel: 'Anh Minh',
          captionSegments: [],
          mine: true,
        },
      ],
      1_700_000_000_000,
    );
    expect(reelCached).toHaveLength(1);
    expect(reelCached[0]!.heldAt).toBe('2026-12-22T09:00:00Z');
    expect(reelCached[0]!.text).toContain('bảo hành 12 tháng');
    expect(reelCached[0]!.speakerOrAuthor).toBe('Anh Minh');

    const { kv } = createMemoryKeyValue();
    const momentsCache = createMomentsSearchCache(kv);
    registerMomentsSearchCache(momentsCache);

    await momentsCache.upsertReelHighlights({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      items: reelCached,
      savedAt: Date.now(),
    });

    const props: QuickKnowledgeSearchModalProps = {
      visible: true,
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: true,
      isBlocked: false,
      meetings: [makeMeeting(MEETING_1, 'Họp ký hợp đồng Q1')],
      cachedSnapshot: null,
      onClose: vi.fn(),
      onOpenMeeting: vi.fn(),
    };

    let tree = await renderAndSettle(props);
    let input = findByType(tree, stubs.TextInput)[0]!;
    (input.props as { onChangeText: (v: string) => void }).onChangeText('bao hanh');
    tree = await renderAndSettle(props);
    expect(findByType(tree, stubs.Pressable)).toHaveLength(1);

    // Click Clear ("Xóa"), then type the query again -> cached moments must still be available.
    const clearBtn = findByType(tree, stubs.SecondaryButton).find(
      (el) => (el.props as { label?: string }).label === 'Xóa',
    );
    expect(clearBtn).toBeDefined();
    (clearBtn!.props as { onPress: () => void }).onPress();
    tree = await renderAndSettle(props);
    expect(findByType(tree, stubs.Pressable)).toHaveLength(0);

    input = findByType(tree, stubs.TextInput)[0]!;
    (input.props as { onChangeText: (v: string) => void }).onChangeText('bao hanh');
    tree = await renderAndSettle(props);
    expect(findByType(tree, stubs.Pressable)).toHaveLength(1);
  });

  it('resolves fractional-second transcript lines for whole-second highlight anchors', () => {
    const fractionalSegments: MeetingTranscriptSegment[] = [
      {
        id: SEG_1,
        stage: 'published',
        startSeconds: 8.0,
        endSeconds: 12.5,
        speakerLabel: 'Anh Nam',
        text: 'Dòng trước kết thúc ở 12.5 giây.',
        corrected: false,
        source: 'ludy',
      },
      {
        id: SEG_2,
        stage: 'published',
        startSeconds: 12.7,
        endSeconds: 15.0,
        speakerLabel: 'Chị Lan',
        text: 'Chốt giá 45 triệu đồng ngay tại mốc 12.7 giây.',
        corrected: false,
        source: 'ludy',
      },
    ];

    const cached = buildCachedMomentItemsFromHighlights({
      meetingId: MEETING_1,
      meetingTitle: 'Họp chốt giá',
      heldAt: '2026-12-22T09:00:00Z',
      highlights: [
        {
          id: 'hl-frac-12',
          startSeconds: 12,
          endSeconds: 12,
          markedBy: 'Chị Lan',
          markedAt: '2026-12-22T09:05:00Z',
          mine: true,
        },
      ],
      segments: fractionalSegments,
      cachedAt: 1_700_000_000_000,
    });
    expect(cached).toHaveLength(1);
    expect(cached[0]!.segmentId).toBe(SEG_2);

    const jump = resolveInitialSeekJumpTarget({
      initialSegmentId: null,
      initialSeekSeconds: 12,
      segments: fractionalSegments,
    });
    expect(jump.shouldOpenTranscript).toBe(true);
    expect(jump.segmentId).toBe(SEG_2);
    expect(jump.targetSeconds).toBe(12);
  });

  it('merges reel highlights without dropping detail-cached highlights or segmentIds and purges cleared recorder markers on online submit', async () => {
    const { kv } = createMemoryKeyValue();
    const momentsCache = createMomentsSearchCache(kv);
    registerMomentsSearchCache(momentsCache);
    const now = Date.now();
    await momentsCache.upsertMeetingHighlights({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: now,
      meetingId: MEETING_1,
      meetingTitle: 'Họp A',
      heldAt: '2026-12-20T09:00:00Z',
      items: [
        {
          id: 'hl-keep-1',
          source: 'highlight',
          category: 'important',
          meetingId: MEETING_1,
          meetingTitle: 'Họp A',
          heldAt: '2026-12-20T09:00:00Z',
          startSeconds: 15,
          endSeconds: 15,
          text: 'Mốc chi tiết 1',
          speakerOrAuthor: 'Anh Nam',
          segmentId: SEG_1,
          mine: true,
          cachedAt: now,
        },
        {
          id: 'hl-overlap-2',
          source: 'highlight',
          category: 'important',
          meetingId: MEETING_1,
          meetingTitle: 'Họp A',
          heldAt: '2026-12-20T09:00:00Z',
          startSeconds: 85,
          endSeconds: 85,
          text: 'Mốc chi tiết 2',
          speakerOrAuthor: 'Chị Lan',
          segmentId: SEG_2,
          mine: true,
          cachedAt: now,
        },
      ],
    });

    // Partial reel update touching only hl-overlap-2 (with segmentId: null) must preserve hl-keep-1 and SEG_2.
    const mergedSnap = await momentsCache.upsertReelHighlights({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: now + 1000,
      items: [
        {
          id: 'hl-overlap-2',
          source: 'highlight',
          category: 'important',
          meetingId: MEETING_1,
          meetingTitle: 'Họp A',
          heldAt: '2026-12-20T09:00:00Z',
          startSeconds: 85,
          endSeconds: 95,
          text: 'Mốc chi tiết 2 cập nhật từ reel',
          speakerOrAuthor: 'Chị Lan',
          segmentId: null,
          mine: true,
          cachedAt: now + 1000,
        },
      ],
    });
    const bucketItems = mergedSnap?.meetings[MEETING_1]?.items ?? [];
    expect(bucketItems.map((i) => i.id).sort()).toEqual(['hl-keep-1', 'hl-overlap-2']);
    expect(bucketItems.find((i) => i.id === 'hl-overlap-2')?.segmentId).toBe(SEG_2);

    // Seed a cached private marker for MEETING_1, then run online submit where notesGet returns empty body.
    await momentsCache.upsertMeetingMarkers({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      savedAt: now + 2000,
      meetingId: MEETING_1,
      meetingTitle: 'Họp A',
      heldAt: '2026-12-20T09:00:00Z',
      items: buildCachedMomentItemsFromNotes({
        meetingId: MEETING_1,
        meetingTitle: 'Họp A',
        heldAt: '2026-12-20T09:00:00Z',
        notesBody: '[01:05] [Rủi ro] Ghi chú cũ cần bị xóa',
        cachedAt: now + 2000,
      }),
    });

    actionsMock.loadDecisionRegister.mockResolvedValueOnce({
      ok: true,
      value: { rows: [], nextCursor: null, total: 0 },
    });
    actionsMock.loadOpenActionItems.mockResolvedValueOnce({
      ok: true,
      value: { result: { rows: [], nextCursor: null, total: 0 }, chartPositions: [] },
    });
    actionsMock.searchMeetingTranscripts.mockResolvedValueOnce({
      ok: true,
      value: { hits: [] },
    });
    mockListReel.mockResolvedValueOnce({ items: [] });
    mockNotesGet.mockResolvedValueOnce({ meetingId: MEETING_1, body: '', updatedAt: null });

    const props: QuickKnowledgeSearchModalProps = {
      visible: true,
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      isBlocked: false,
      meetings: [makeMeeting(MEETING_1, 'Họp A', USER_1)],
      cachedSnapshot: null,
      onClose: vi.fn(),
      onOpenMeeting: vi.fn(),
    };

    let tree = await renderAndSettle(props);
    const input = findByType(tree, stubs.TextInput)[0]!;
    (input.props as { onChangeText: (v: string) => void }).onChangeText('ghi chu cu');
    tree = await renderAndSettle(props);
    expect(findByType(tree, stubs.Pressable)).toHaveLength(1);

    const submit = findByType(tree, stubs.PrimaryButton)[0]!;
    (submit.props as { onPress: () => void }).onPress();
    await flushMicrotasks(12);
    tree = await renderAndSettle(props);

    const afterPurge = await momentsCache.load(SERVER_A, ORG_A, USER_1);
    const remainingMarkers = (afterPurge?.meetings[MEETING_1]?.items ?? []).filter(
      (i) => i.source === 'marker',
    );
    expect(remainingMarkers).toHaveLength(0);
  });
});
