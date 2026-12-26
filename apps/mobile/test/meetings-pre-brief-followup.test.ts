// SPDX-License-Identifier: AGPL-3.0-only
// Unit, behavioral, ADR-0047, multi-tenant fencing, and Hermes-safety tests for
// Mobile Pre-Meeting Brief sheet/pre-record card & Post-Meeting Quick Follow-up bar (issue #12446).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LudyClient } from '@ludy/client';
import type { SharePort } from '../src/platform/share.ts';
import type { CachedMeetingsSnapshot } from '../src/screens/meetings/cache.ts';
import {
  PRE_BRIEF_FOLLOWUP_MESSAGES,
  preBriefText,
} from '../src/screens/meetings/i18n-pre-brief-followup.ts';
import type {
  MeetingBriefFacts,
  MeetingResults,
  UpcomingAgendaEvent,
} from '../src/screens/meetings/model.ts';
import {
  buildOfflinePreMeetingBriefFromCache,
  buildPostMeetingQuickFollowup,
  buildPreMeetingBriefFromFacts,
  canShowApprovalsJump,
  FOLLOWUP_MAX_DECISIONS,
  FOLLOWUP_MAX_OPEN_ACTIONS,
  foldTextForCacheMatch,
  isValidBriefAgendaId,
  resolvePreMeetingRecordCtaState,
  sanitizeBriefOrFollowupLine,
  scrubExternalShareLine,
  stripRawUuids,
} from '../src/screens/meetings/pre-brief-followup-model.ts';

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
  mounted: false,
  postUnmountSetStates: 0,
}));

const runtimeHarness = vi.hoisted(() => ({
  epoch: 1,
  sessionState: {
    status: 'active' as 'active' | 'locked' | 'signed-out',
    serverUrl: 'https://api.example.test',
    orgSlug: 'org-alpha',
  },
  boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
  listeners: new Set<() => void>(),
  briefFactsMock: vi.fn(),
  meetingGetMock: vi.fn(),
  meetingResultsGetMock: vi.fn(),
  cacheLoadMock: vi.fn(),
  cacheClearScopeMock: vi.fn((..._args: unknown[]) => Promise.resolve()),
  cacheEvictMeetingMock: vi.fn((..._args: unknown[]) => Promise.resolve()),
  reportKernelError: vi.fn(),
}));

const stubComponents = vi.hoisted(() => {
  const ActivityIndicator = (_props: Record<string, unknown>): ReactNode => null;
  const Badge = (_props: Record<string, unknown>): ReactNode => null;
  const Banner = (_props: Record<string, unknown>): ReactNode => null;
  const Body = (_props: Record<string, unknown>): ReactNode => null;
  const Modal = (_props: Record<string, unknown>): ReactNode => null;
  const Pressable = (_props: Record<string, unknown>): ReactNode => null;
  const PrimaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const ScrollView = (_props: Record<string, unknown>): ReactNode => null;
  const SecondaryButton = (_props: Record<string, unknown>): ReactNode => null;
  const SectionHeading = (_props: Record<string, unknown>): ReactNode => null;
  const Text = (_props: Record<string, unknown>): ReactNode => null;
  const Title = (_props: Record<string, unknown>): ReactNode => null;
  const View = (_props: Record<string, unknown>): ReactNode => null;
  return {
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    Modal,
    Pressable,
    PrimaryButton,
    ScrollView,
    SecondaryButton,
    SectionHeading,
    Text,
    Title,
    View,
  };
});

const STUB_SET = new Set<unknown>(Object.values(stubComponents));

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
        if (!hookDriver.mounted) {
          hookDriver.postUnmountSetStates += 1;
          return;
        }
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
  ActivityIndicator: stubComponents.ActivityIndicator,
  Modal: stubComponents.Modal,
  Pressable: stubComponents.Pressable,
  ScrollView: stubComponents.ScrollView,
  Text: stubComponents.Text,
  View: stubComponents.View,
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator } = await import('../src/i18n.ts');
  return {
    clientFor: () => ({
      meetings: {
        get: (payload: unknown) => runtimeHarness.meetingGetMock(payload),
        results: {
          get: (payload: unknown) => runtimeHarness.meetingResultsGetMock(payload),
        },
        brief: {
          facts: (payload: unknown) => runtimeHarness.briefFactsMock(payload),
        },
      },
    }),
    meetingsCache: {
      epoch: () => runtimeHarness.epoch,
      load: (...args: unknown[]) => runtimeHarness.cacheLoadMock(...args),
      clearScope: (...args: unknown[]) => runtimeHarness.cacheClearScopeMock(...args),
      evictMeeting: (...args: unknown[]) => runtimeHarness.cacheEvictMeetingMock(...args),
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
    t: createTranslator('vi'),
  };
});

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: stubComponents.Badge,
  Banner: stubComponents.Banner,
  Body: stubComponents.Body,
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
  Title: stubComponents.Title,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>({}, { get: () => ({}) }),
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

const { loadAgendaBriefFacts } = await import('../src/screens/meetings/actions.ts');
const { PreMeetingBriefSheet, PreRecordBriefCard } = await import(
  '../src/screens/meetings/PreMeetingBriefSheet.tsx'
);
const { PostMeetingQuickFollowupBar } = await import(
  '../src/screens/meetings/PostMeetingQuickFollowupBar.tsx'
);
const { UpcomingMeetingsCard } = await import(
  '../src/screens/meetings/UpcomingMeetingsCard.tsx'
);

const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER = 'https://api.example.test';
const ORG = 'org-alpha';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const AGENDA_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_1 = '00000000-0000-4000-8000-000000000301';
const PARTY_1 = '00000000-0000-4000-8000-000000000401';
const DEAL_1 = '00000000-0000-4000-8000-000000000501';
const ITEM_1 = '00000000-0000-4000-8000-000000000601';

function resetHookDriver(): void {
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
  hookDriver.mounted = false;
  hookDriver.postUnmountSetStates = 0;
}

function materializeTree(node: ReactNode): ReactNode {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((child) => materializeTree(child));
  if (!isValidElement(node)) return node;
  const props = node.props as Record<string, unknown>;
  if (typeof node.type === 'function' && !STUB_SET.has(node.type)) {
    const rendered = (node.type as (p: Record<string, unknown>) => ReactNode)(props);
    return materializeTree(rendered);
  }
  if ('children' in props) {
    return Object.assign({}, node, {
      props: {
        ...props,
        children: materializeTree(props['children'] as ReactNode),
      },
    });
  }
  return node;
}

function createDriver<P>(Component: (props: P) => ReactNode) {
  let latestProps: P | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: P): ReactNode {
    latestProps = props;
    hookDriver.mounted = true;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const rawTree = Component(props);
    const tree = materializeTree(rawTree);
    latestTree = tree;

    const pending = hookDriver.pendingEffects.splice(0);
    for (const item of pending) {
      const prev = hookDriver.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      const cleanup = item.effect();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup };
    }
    return tree;
  }

  function render(props: P): ReactNode {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    return tree;
  }

  async function settle(): Promise<ReactNode> {
    for (let round = 0; round < 6; round += 1) {
      for (let tick = 0; tick < 8; tick += 1) {
        await Promise.resolve();
      }
      if (!latestProps || !hookDriver.dirty) break;
      let safety = 0;
      while (hookDriver.dirty && safety < 25) {
        safety += 1;
        renderOnce(latestProps);
      }
    }
    return latestTree;
  }

  function unmount(): void {
    hookDriver.mounted = false;
    for (const rec of hookDriver.effects) {
      if (rec && typeof rec.cleanup === 'function') rec.cleanup();
    }
    resetHookDriver();
  }

  return { render, settle, unmount };
}

function findByType(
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
    if (cur.type === component) out.push(cur as ReactElement<Record<string, unknown>>);
    const props = cur.props as Record<string, unknown>;
    if ('children' in props) visit(props['children'] as ReactNode);
  };
  visit(node);
  return out;
}

function collectAllText(node: ReactNode): string[] {
  const texts: string[] = [];
  for (const el of findByType(node, stubComponents.Text)) {
    if (typeof el.props['children'] === 'string') texts.push(el.props['children']);
  }
  for (const el of findByType(node, stubComponents.Body)) {
    if (typeof el.props['children'] === 'string') texts.push(el.props['children']);
  }
  for (const el of findByType(node, stubComponents.Badge)) {
    if (typeof el.props['label'] === 'string') texts.push(el.props['label']);
  }
  for (const el of findByType(node, stubComponents.Title)) {
    if (typeof el.props['children'] === 'string') texts.push(el.props['children']);
  }
  for (const el of findByType(node, stubComponents.SectionHeading)) {
    if (typeof el.props['children'] === 'string') texts.push(el.props['children']);
  }
  return texts;
}

function makeEvent(overrides: Partial<UpcomingAgendaEvent> = {}): UpcomingAgendaEvent {
  return {
    id: AGENDA_1,
    title: 'Họp chốt hợp đồng Công ty Minh Anh',
    startsAt: '2026-12-25T09:00:00.000Z',
    endsAt: '2026-12-25T10:00:00.000Z',
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    invitees: 4,
    meetingId: null,
    ...overrides,
  };
}

function makeFacts(overrides: Partial<MeetingBriefFacts> = {}): MeetingBriefFacts {
  return {
    previous: {
      meetingId: MEETING_1,
      title: 'Họp giới thiệu gói phần mềm Minh Anh',
      startedAt: '2026-12-18T09:00:00.000Z',
    },
    decisions: [
      `Giảm 10% cho hợp đồng 12 tháng (${MEETING_1})`,
      'Bàn giao tài liệu kỹ thuật trước ngày 24/12',
    ],
    items: [
      {
        id: ITEM_1,
        title: 'Gửi hợp đồng mẫu cho anh Hùng',
        who: 'Lan',
        whoUserId: null,
        assigneeSeat: null,
        when: '2026-12-26',
        whenDate: '2026-12-26',
        assigned: false,
        taskStatus: null,
        due: '2026-12-26',
      },
    ],
    customer: { partyId: PARTY_1, name: 'Công ty Minh Anh' },
    deals: [
      {
        id: DEAL_1,
        title: 'Gói doanh nghiệp 2027',
        stage: 'Đàm phán',
        amount: '150000000',
        expectedClose: '2026-12-30',
      },
    ],
    supplier: null,
    receivable: null,
    sign: null,
    empty: false,
    ...overrides,
  };
}

function makePublishedResults(overrides: Partial<MeetingResults> = {}): MeetingResults {
  return {
    draft: {
      summary: 'SECRET DRAFT SUMMARY MUST NOT LEAK',
      decisions: ['SECRET DRAFT DECISION'],
      tainted: true,
    },
    published: {
      summary: 'Đã thống nhất lịch triển khai trong tháng 1.',
      decisions: [
        `Chốt giá 150 triệu (${MEETING_1})`,
        'Triển khai giai đoạn 1 từ 05/01',
      ],
      tainted: false,
    },
    items: [
      {
        id: ITEM_1,
        stage: 'published',
        status: 'suggested',
        title: 'Gửi hóa đơn đặt cọc https://evil.test/steal?ticket=1',
        who: 'Nguyễn Lan',
        whoUserId: null,
        when: '',
        whenDate: '2026-12-28',
        tainted: false,
        clean: true,
        flags: [],
        positions: [],
        suggestion: null,
        transcriptSeconds: null,
        updatedAt: '2026-12-24T08:00:00.000Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000602',
        stage: 'published',
        status: 'accepted',
        title: 'Việc đã giao không cần lặp lại',
        who: 'Minh',
        whoUserId: null,
        when: '',
        whenDate: null,
        tainted: false,
        clean: true,
        flags: [],
        positions: [],
        suggestion: null,
        transcriptSeconds: null,
        updatedAt: '2026-12-24T08:00:00.000Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000603',
        stage: 'draft',
        status: 'suggested',
        title: 'SECRET DRAFT ACTION ITEM',
        who: 'Ẩn danh',
        whoUserId: null,
        when: '',
        whenDate: null,
        tainted: true,
        clean: false,
        flags: [],
        positions: [],
        suggestion: null,
        transcriptSeconds: null,
        updatedAt: '2026-12-24T08:00:00.000Z',
      },
    ],
    ...overrides,
  } as unknown as MeetingResults;
}

function makeCachedSnapshot(): CachedMeetingsSnapshot {
  return {
    v: 1,
    serverUrl: SERVER,
    orgSlug: ORG,
    userId: USER_1,
    savedAt: Date.parse('2026-12-24T07:00:00.000Z'),
    meetings: [],
    details: {
      [MEETING_1]: {
        meetingId: MEETING_1,
        cachedAt: Date.parse('2026-12-24T07:00:00.000Z'),
        meeting: {
          id: MEETING_1,
          title: 'Họp đánh giá Công ty Minh Anh',
          language: 'vi',
          visibility: 'attendees',
          status: 'completed',
          recorderUserId: USER_1,
          startedAt: '2026-12-18T09:00:00.000Z',
          endedAt: '2026-12-18T09:45:00.000Z',
          lengthSeconds: 2700,
          keepVideo: false,
          liveNotes: false,
          summaryTemplate: 'general',
          place: null,
          audioRetentionDate: null,
          textRetentionDate: null,
          hasAudio: false,
          hasVideo: false,
          hasTranscript: false,
          platform: null,
          readersCount: 2,
          readers: [USER_1],
          createdAt: '2026-12-18T09:00:00.000Z',
          updatedAt: '2026-12-18T10:00:00.000Z',
        } as unknown as CachedMeetingsSnapshot['details'][string]['meeting'],
        results: makePublishedResults(),
      },
    },
  };
}

describe('i18n-pre-brief-followup VI/EN dictionary (#12446)', () => {
  it('has full VI/EN key parity, full Vietnamese diacritics, and zero long dashes', () => {
    expect(Object.keys(PRE_BRIEF_FOLLOWUP_MESSAGES.en)).toEqual(
      Object.keys(PRE_BRIEF_FOLLOWUP_MESSAGES.vi),
    );
    expect(JSON.stringify(PRE_BRIEF_FOLLOWUP_MESSAGES)).not.toMatch(/[\u2013\u2014]/);
    expect(preBriefText('vi', 'preBriefTrigger')).toBe('Tóm tắt trước họp');
    expect(preBriefText('vi', 'preBriefRecordNow')).toBe('Ghi âm ngay');
    expect(preBriefText('vi', 'followupShare')).toBe('Chia sẻ theo sát');
    expect(preBriefText('vi', 'followupCopy')).toBe('Sao chép theo sát');
    expect(preBriefText('vi', 'followupOpenApprovals')).toBe('Mở hàng đợi duyệt');
    expect(preBriefText('vi', 'followupDraftGatedTitle')).toBe('Xuất bản biên bản trước');
    expect(preBriefText('vi', 'preBriefTriggerA11y', { title: 'Họp Q4' })).toBe(
      'Xem tóm tắt trước họp cho Họp Q4',
    );
  });
});

describe('pre-brief-followup-model pure logic (#12446)', () => {
  it('strips BiDi/control chars, lone surrogates, raw UUIDs, emails, and URLs', () => {
    expect(stripRawUuids(`Họp (${MEETING_1}) [${PARTY_1}]`)).toBe('Họp');
    expect(
      sanitizeBriefOrFollowupLine(`\u202eHọp\u0007 quý 4 \ud800(${MEETING_1})\u2014OK`),
    ).toBe('Họp quý 4 -OK');
    expect(
      scrubExternalShareLine(
        `Liên hệ a@example.com https://ludy.vn/a?ticket=1 LUDY.VN/secret /API/meetings/${MEETING_1}/audio`,
      ),
    ).toBe('Liên hệ');
    expect(foldTextForCacheMatch('Công ty Đặng Minh Anh')).toBe('cong ty dang minh anh');
    expect(isValidBriefAgendaId(`  ${AGENDA_1}  `)).toBe(true);
    expect(isValidBriefAgendaId('not-a-uuid')).toBe(false);
  });

  it('builds live Pre-Meeting Brief with decimal-string deal amounts and strips raw UUIDs', () => {
    const model = buildPreMeetingBriefFromFacts({
      facts: makeFacts(),
      locale: 'vi',
      inviteesCount: 4,
    });
    expect(model.source).toBe('live');
    expect(model.empty).toBe(false);
    expect(model.customerName).toBe('Công ty Minh Anh');
    expect(model.inviteesCount).toBe(4);
    expect(model.deals[0]?.amountDisplay).toBe('150.000.000 VND');
    expect(model.deals[0]?.expectedCloseDisplay).toBe('30/12/2026');
    expect(model.decisions[0]).toBe('Giảm 10% cho hợp đồng 12 tháng');
    expect(model.decisions[0]).not.toContain(MEETING_1);
    expect(model.openActions[0]?.owner).toBe('Lan');
    expect(model.openActions[0]?.dueDisplay).toBe('26/12/2026');

    // Includes supplier payables, overdue receivables, and sign contracts/obligations even with no deals/decisions
    const financeAndSignFacts: MeetingBriefFacts = {
      previous: null,
      decisions: [],
      items: [],
      customer: null,
      deals: [],
      supplier: {
        partyId: PARTY_1,
        payableCount: 2,
        payableTotals: [{ currency: 'VND', amount: '45000000' }],
        omittedCurrencyCount: 0,
        oldestPayableDate: '2026-12-01',
        recentBills: [],
      },
      receivable: {
        partyId: PARTY_1,
        openCount: 3,
        overdueCount: 1,
        openTotals: [{ currency: 'VND', amount: '80000000' }],
        overdueTotals: [{ currency: 'VND', amount: '20000000' }],
        omittedCurrencyCount: 0,
        oldestOverdueDate: '2026-11-15',
        lastPaidDate: null,
        recentInvoices: [],
      },
      sign: {
        partyId: PARTY_1,
        contracts: [
          {
            id: ITEM_1,
            title: 'Hợp đồng cung cấp dịch vụ 2027',
            status: 'in_progress',
            signedCount: 1,
            signerCount: 2,
            expiresAt: null,
            completedAt: null,
          },
        ],
        obligations: [],
      },
      empty: false,
    };
    const financeModel = buildPreMeetingBriefFromFacts({
      facts: financeAndSignFacts,
      locale: 'vi',
    });
    expect(financeModel.empty).toBe(false);
    expect(financeModel.hasCachedMatch).toBe(true);
    expect(financeModel.receivableSummary).toContain('80.000.000 VND');
    expect(financeModel.supplierSummary).toContain('45.000.000 VND');
    expect(financeModel.signSummaryLines[0]).toContain('Hợp đồng cung cấp dịch vụ 2027 (1/2 đã ký)');
  });

  it('builds offline/party fallback strictly from cached published minutes without leaking drafts or cross-customer data', () => {
    const snapshot = makeCachedSnapshot();
    const matched = buildOfflinePreMeetingBriefFromCache({
      snapshot,
      customerName: 'Minh Anh',
      locale: 'vi',
    });
    expect(matched.source).toBe('offline-cache');
    expect(matched.empty).toBe(false);
    expect(matched.decisions).toContain('Chốt giá 150 triệu');
    expect(matched.decisions.join(' ')).not.toContain('SECRET DRAFT');
    expect(matched.openActions.map((a) => a.title)).not.toContain('SECRET DRAFT ACTION ITEM');
    // Accepted action items are active tasks (not done), so they remain included with assigned: true
    expect(matched.openActions).toContainEqual(
      expect.objectContaining({
        title: 'Việc đã giao không cần lặp lại',
        assigned: true,
      }),
    );

    const unrelatedCustomer = buildOfflinePreMeetingBriefFromCache({
      snapshot,
      customerName: 'Khách hàng Hoàn Toàn Khác',
      locale: 'vi',
    });
    expect(unrelatedCustomer.customerName).toBe('Khách hàng Hoàn Toàn Khác');
    expect(unrelatedCustomer.decisions).toHaveLength(0);
    expect(unrelatedCustomer.openActions).toHaveLength(0);

    // Must not leak through shared legal-entity words ("Công ty"), generic meeting words ("Họp"),
    // or short substring matches ("An" inside "Anh"/"đánh").
    const sharedPrefixCustomer = buildOfflinePreMeetingBriefFromCache({
      snapshot,
      customerName: 'Công ty ABC',
      locale: 'vi',
    });
    expect(sharedPrefixCustomer.decisions).toHaveLength(0);
    expect(sharedPrefixCustomer.openActions).toHaveLength(0);

    const sharedMeetingTitle = buildOfflinePreMeetingBriefFromCache({
      snapshot,
      eventTitle: 'Họp tuần với Hoàng Long',
      locale: 'vi',
    });
    expect(sharedMeetingTitle.decisions).toHaveLength(0);
    expect(sharedMeetingTitle.openActions).toHaveLength(0);

    const substringTrapCustomer = buildOfflinePreMeetingBriefFromCache({
      snapshot,
      customerName: 'An',
      locale: 'vi',
    });
    expect(substringTrapCustomer.decisions).toHaveLength(0);
    expect(substringTrapCustomer.openActions).toHaveLength(0);

    const stopWordOnlyCustomer = buildOfflinePreMeetingBriefFromCache({
      snapshot,
      customerName: 'Công ty TNHH',
      eventTitle: 'Họp đánh giá Công ty Minh Anh',
      locale: 'vi',
    });
    expect(stopWordOnlyCustomer.decisions).toHaveLength(0);
    expect(stopWordOnlyCustomer.openActions).toHaveLength(0);
    expect(stopWordOnlyCustomer.hasCachedMatch).toBe(false);

    // Vietnamese company names containing common syllables ("An Phát" vs "Hòa Phát",
    // "Nam Long" vs "Hoàng Long") must require contiguous whole-word phrase match and never leak.
    const multiCustomerSnap: CachedMeetingsSnapshot = {
      ...snapshot,
      details: {
        'm-hoa-phat': {
          meetingId: '00000000-0000-4000-8000-000000000901',
          cachedAt: Date.now(),
          meeting: {
            ...snapshot.details[MEETING_1]!.meeting,
            id: '00000000-0000-4000-8000-000000000901',
            title: 'Họp Hòa Phát quý 4',
          },
          results: snapshot.details[MEETING_1]!.results,
        },
        'm-hoang-long': {
          meetingId: '00000000-0000-4000-8000-000000000902',
          cachedAt: Date.now(),
          meeting: {
            ...snapshot.details[MEETING_1]!.meeting,
            id: '00000000-0000-4000-8000-000000000902',
            title: 'Họp Hoàng Long tháng 12',
          },
          results: snapshot.details[MEETING_1]!.results,
        },
      },
    };
    const anPhat = buildOfflinePreMeetingBriefFromCache({
      snapshot: multiCustomerSnap,
      customerName: 'Công ty An Phát',
      locale: 'vi',
    });
    expect(anPhat.decisions).toHaveLength(0);
    expect(anPhat.openActions).toHaveLength(0);
    expect(anPhat.hasCachedMatch).toBe(false);

    const namLong = buildOfflinePreMeetingBriefFromCache({
      snapshot: multiCustomerSnap,
      customerName: 'Nam Long',
      locale: 'vi',
    });
    expect(namLong.decisions).toHaveLength(0);
    expect(namLong.openActions).toHaveLength(0);
    expect(namLong.hasCachedMatch).toBe(false);

    // Must never strip lone "Phan" / "Co" or drop 1-char tokens ("A Phát", "Minh Long 1" vs "2")
    const phanLong = buildOfflinePreMeetingBriefFromCache({
      snapshot: multiCustomerSnap,
      customerName: 'Phan Long',
      locale: 'vi',
    });
    expect(phanLong.decisions).toHaveLength(0);
    expect(phanLong.hasCachedMatch).toBe(false);

    const phanMinh = buildOfflinePreMeetingBriefFromCache({
      snapshot,
      customerName: 'Phan Minh',
      locale: 'vi',
    });
    expect(phanMinh.decisions).toHaveLength(0);
    expect(phanMinh.hasCachedMatch).toBe(false);

    const aPhat = buildOfflinePreMeetingBriefFromCache({
      snapshot: multiCustomerSnap,
      customerName: 'A Phát',
      locale: 'vi',
    });
    expect(aPhat.decisions).toHaveLength(0);
    expect(aPhat.hasCachedMatch).toBe(false);

    const minhLong2Snap: CachedMeetingsSnapshot = {
      ...snapshot,
      details: {
        'm-minh-long-2': {
          meetingId: '00000000-0000-4000-8000-000000000903',
          cachedAt: Date.now(),
          meeting: {
            ...snapshot.details[MEETING_1]!.meeting,
            id: '00000000-0000-4000-8000-000000000903',
            title: 'Họp Minh Long 2 quý 4',
          },
          results: snapshot.details[MEETING_1]!.results,
        },
      },
    };
    const minhLong1 = buildOfflinePreMeetingBriefFromCache({
      snapshot: minhLong2Snap,
      customerName: 'Minh Long 1',
      locale: 'vi',
    });
    expect(minhLong1.decisions).toHaveLength(0);
    expect(minhLong1.hasCachedMatch).toBe(false);
  });

  it('enforces viewer, active-recording, offline, ended, pending-upload, and already-recorded CTA guards', () => {
    expect(resolvePreMeetingRecordCtaState({ role: 'viewer', isRecordingActive: false })).toEqual({
      canRecord: false,
      disabled: true,
      reason: 'viewer',
    });
    expect(resolvePreMeetingRecordCtaState({ role: 'member', isRecordingActive: true })).toEqual({
      canRecord: false,
      disabled: true,
      reason: 'recording-active',
    });
    expect(
      resolvePreMeetingRecordCtaState({
        role: 'member',
        isRecordingActive: false,
        isReadOnly: true,
      }),
    ).toEqual({
      canRecord: false,
      disabled: true,
      reason: 'offline',
    });
    expect(
      resolvePreMeetingRecordCtaState({
        role: 'member',
        isRecordingActive: false,
        endsAt: '2026-12-24T08:00:00.000Z',
        nowMs: Date.parse('2026-12-24T09:00:00.000Z'),
      }),
    ).toEqual({
      canRecord: false,
      disabled: true,
      reason: 'ended',
    });
    expect(
      resolvePreMeetingRecordCtaState({
        role: 'member',
        isRecordingActive: false,
        isPendingUpload: true,
      }),
    ).toEqual({
      canRecord: false,
      disabled: true,
      reason: 'pending-upload',
    });
    expect(
      resolvePreMeetingRecordCtaState({
        role: 'owner',
        isRecordingActive: false,
        recordedMeetingId: MEETING_1,
      }),
    ).toEqual({
      canRecord: false,
      disabled: true,
      reason: 'already-recorded',
    });
    expect(resolvePreMeetingRecordCtaState({ role: 'member', isRecordingActive: false })).toEqual({
      canRecord: true,
      disabled: false,
      reason: null,
    });
    expect(canShowApprovalsJump('viewer')).toBe(false);
    expect(canShowApprovalsJump('member')).toBe(true);
    expect(canShowApprovalsJump('admin')).toBe(true);
    expect(canShowApprovalsJump('owner')).toBe(true);
  });

  it('formats concise ADR-0047 published-only quick follow-up recap capped at 5 decisions and 8 open actions', () => {
    const manyDecisions = Array.from({ length: 7 }, (_, i) => `Quyết định ${i + 1}`);
    const manyItems = Array.from({ length: 10 }, (_, i) => ({
      id: `00000000-0000-4000-8000-0000000007${String(i).padStart(2, '0')}`,
      stage: 'published' as const,
      status: 'suggested' as const,
      title: `Hành động ${i + 1}`,
      who: i === 0 ? 'secret@example.com' : 'Hùng',
      whoUserId: null,
      when: '',
      whenDate: '2026-12-29',
      tainted: false,
      clean: true,
      flags: [],
      positions: [],
      suggestion: null,
      transcriptSeconds: null,
      updatedAt: '2026-12-24T08:00:00.000Z',
    }));

    const out = buildPostMeetingQuickFollowup({
      title: `Họp tuần 52 (${MEETING_1})`,
      heldAtLabel: '24/12/2026 09:00',
      results: makePublishedResults({
        published: {
          id: MEETING_1,
          feature: 'manual',
          stage: 'published',
          summary: 'Tóm tắt',
          decisions: manyDecisions,
          tainted: false,
        },
        items: manyItems as unknown as MeetingResults['items'],
      }),
      locale: 'vi',
    });
    expect(out.status).toBe('ready');
    if (out.status !== 'ready') return;
    expect(out.decisionsCount).toBe(FOLLOWUP_MAX_DECISIONS);
    expect(out.openActionsCount).toBe(FOLLOWUP_MAX_OPEN_ACTIONS);
    expect(out.publishedTainted).toBe(false);

    const taintedItemRes = buildPostMeetingQuickFollowup({
      title: 'Họp có mục AI',
      heldAtLabel: '24/12/2026',
      results: makePublishedResults({
        published: {
          id: MEETING_1,
          feature: 'manual',
          stage: 'published',
          summary: 'Tóm tắt',
          decisions: [],
          tainted: false,
        },
        items: [
          {
            ...manyItems[0]!,
            tainted: true,
          },
        ] as unknown as MeetingResults['items'],
      }),
      locale: 'vi',
    });
    expect(taintedItemRes.status).toBe('ready');
    if (taintedItemRes.status === 'ready') {
      expect(taintedItemRes.publishedTainted).toBe(true);
    }
    expect(out.text).toContain('Theo sát sau họp: Họp tuần 52');
    expect(out.text).toContain('(+2 quyết định khác)');
    expect(out.text).toContain('(+2 việc cần làm khác)');
    expect(out.text).not.toContain('SECRET DRAFT');
    expect(out.text).not.toContain('secret@example.com');
    expect(out.text).not.toContain(MEETING_1);
    expect(out.text).not.toContain('\u2014');
  });

  it('strictly gates unpublished recorder drafts with unpublished-draft status and never leaks draft text', () => {
    const draftOnly: MeetingResults = {
      draft: {
        summary: 'CONFIDENTIAL DRAFT ONLY',
        decisions: ['DRAFT DECISION'],
        tainted: false,
      },
      published: null,
      items: [
        {
          id: ITEM_1,
          stage: 'draft',
          status: 'suggested',
          title: 'DRAFT ACTION',
          who: 'Lan',
          whoUserId: null,
          when: '',
          whenDate: null,
          tainted: false,
          clean: true,
          flags: [],
          positions: [],
          suggestion: null,
          transcriptSeconds: null,
          updatedAt: '2026-12-24T08:00:00.000Z',
        },
      ],
    } as unknown as MeetingResults;

    expect(
      buildPostMeetingQuickFollowup({
        title: 'Họp nội bộ',
        heldAtLabel: '24/12/2026',
        results: draftOnly,
        locale: 'vi',
      }),
    ).toEqual({ status: 'unpublished-draft' });
  });

  it('withholds contact_in_title items and phone numbers from decisions, actions, owner, due text, and summary while keeping currency & dates', () => {
    const contactResults = makePublishedResults({
      published: {
        id: MEETING_1,
        feature: 'manual',
        stage: 'published',
        summary: 'Liên hệ anh Hùng 0912 345 678 để xác nhận',
        decisions: [
          'Chốt giá 150.000.000 VND trước 24/12/2026',
          'Chốt ngân sách 150000000 VND cho năm 2027',
          'Họp lại lúc 14:00 24/12/2026 để chốt triển khai 05/12 - 10/12/2026',
          'Gọi hotline 0912 345 678 ngay hôm nay',
        ],
        tainted: false,
      },
      items: [
        {
          id: ITEM_1,
          stage: 'published',
          status: 'suggested',
          title: 'Gọi anh Hùng về hợp đồng',
          who: 'Lan',
          whoUserId: null,
          when: '',
          whenDate: '2026-12-29',
          tainted: false,
          clean: true,
          flags: ['contact_in_title'],
          positions: [],
          suggestion: null,
          transcriptSeconds: null,
          updatedAt: '2026-12-24T08:00:00.000Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000602',
          stage: 'published',
          status: 'suggested',
          title: 'Gọi số +84 912 345 678 xác nhận giao hàng',
          who: 'Minh',
          whoUserId: null,
          when: '',
          whenDate: null,
          tainted: false,
          clean: true,
          flags: [],
          positions: [],
          suggestion: null,
          transcriptSeconds: null,
          updatedAt: '2026-12-24T08:00:00.000Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000603',
          stage: 'published',
          status: 'accepted',
          title: 'Gửi hợp đồng bản mềm',
          who: '0987 654 321',
          whoUserId: null,
          when: 'gọi 0912/345/678',
          whenDate: null,
          tainted: false,
          clean: true,
          flags: [],
          positions: [],
          suggestion: null,
          transcriptSeconds: null,
          updatedAt: '2026-12-24T08:00:00.000Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000604',
          stage: 'published',
          status: 'dismissed',
          title: 'Mục đã bỏ qua không được chia sẻ',
          who: 'Minh',
          whoUserId: null,
          when: '',
          whenDate: null,
          tainted: false,
          clean: true,
          flags: [],
          positions: [],
          suggestion: null,
          transcriptSeconds: null,
          updatedAt: '2026-12-24T08:00:00.000Z',
        },
      ] as unknown as MeetingResults['items'],
    });

    const out = buildPostMeetingQuickFollowup({
      title: 'Họp triển khai',
      heldAtLabel: '14:00 24/12/2026',
      results: contactResults,
      locale: 'vi',
    });
    expect(out.status).toBe('ready');
    if (out.status !== 'ready') return;
    expect(out.decisionsCount).toBe(3);
    expect(out.openActionsCount).toBe(1);
    expect(out.text).toContain('Thời gian: 14:00 24/12/2026');
    expect(out.text).toContain('Chốt giá 150.000.000 VND trước 24/12/2026');
    expect(out.text).toContain('Chốt ngân sách 150000000 VND cho năm 2027');
    expect(out.text).toContain('Họp lại lúc 14:00 24/12/2026 để chốt triển khai 05/12 - 10/12/2026');
    expect(out.text).toContain('- [ ] Gửi hợp đồng bản mềm');
    expect(out.text).not.toContain('Mục đã bỏ qua không được chia sẻ');
    expect(out.text).not.toContain('0912 345 678');
    expect(out.text).not.toContain('0987 654 321');
    expect(out.text).not.toContain('0912/345/678');
    expect(out.text).not.toContain('Gọi anh Hùng về hợp đồng');

    // Summary-only published minutes containing a phone number must be withheld cleanly
    const phoneSummaryOnly = buildPostMeetingQuickFollowup({
      title: 'Họp nhanh',
      heldAtLabel: '24/12/2026',
      results: makePublishedResults({
        published: {
          id: MEETING_1,
          feature: 'manual',
          stage: 'published',
          summary: 'SĐT liên hệ 0912 345 678',
          decisions: [],
          tainted: false,
        },
        items: [],
      }),
      locale: 'vi',
    });
    expect(phoneSummaryOnly).toEqual({ status: 'empty' });
  });
});

describe('loadAgendaBriefFacts action (#12446)', () => {
  it('calls client.meetings.brief.facts with { meetingId: null, agendaId } and enforces guards', async () => {
    const factsRpc = vi.fn(async () => makeFacts());
    const client = {
      meetings: { brief: { facts: factsRpc } },
    } as unknown as LudyClient;

    expect(
      await loadAgendaBriefFacts({ client, isOffline: true }, { agendaId: AGENDA_1, role: 'member' }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadAgendaBriefFacts({ client }, { agendaId: AGENDA_1, role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadAgendaBriefFacts({ client }, { agendaId: AGENDA_1, role: 'member', accessRevoked: true }),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await loadAgendaBriefFacts({ client }, { agendaId: 'invalid', role: 'member' }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    const res = await loadAgendaBriefFacts({ client }, { agendaId: `  ${AGENDA_1}  `, role: 'member' });
    expect(res.ok).toBe(true);
    expect(factsRpc).toHaveBeenCalledTimes(1);
    expect(factsRpc).toHaveBeenCalledWith({ meetingId: null, agendaId: AGENDA_1 });
  });
});

describe('Component behavior: UpcomingMeetingsCard, PreMeetingBriefSheet, PreRecordBriefCard, PostMeetingQuickFollowupBar (#12446)', () => {
  beforeEach(() => {
    resetHookDriver();
    runtimeHarness.epoch = 1;
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG,
    };
    runtimeHarness.boundUserId = USER_1;
    runtimeHarness.listeners.clear();
    runtimeHarness.briefFactsMock.mockReset();
    runtimeHarness.meetingGetMock.mockReset();
    runtimeHarness.meetingResultsGetMock.mockReset();
    runtimeHarness.cacheLoadMock.mockReset();
    runtimeHarness.cacheClearScopeMock.mockReset();
    runtimeHarness.cacheEvictMeetingMock.mockReset();
    runtimeHarness.reportKernelError.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders 48px "Tóm tắt trước họp" button on unrecorded upcoming events only when onOpenBrief is provided', () => {
    const onOpenBrief = vi.fn();
    const driver = createDriver(UpcomingMeetingsCard);
    const event = makeEvent();
    const tree = driver.render({
      events: [event],
      role: 'member',
      locale: 'vi',
      isRecordingActive: false,
      nowMs: Date.parse('2026-12-25T08:00:00.000Z'),
      onOpenMeeting: vi.fn(),
      onRecordEvent: vi.fn(),
      onOpenBrief,
    });

    const pressables = findByType(tree, stubComponents.Pressable);
    const briefBtn = pressables.find((p) => p.props['testID'] === `upcoming-brief-btn-${AGENDA_1}`);
    expect(briefBtn).toBeDefined();
    expect(briefBtn?.props['accessibilityRole']).toBe('button');
    expect(briefBtn?.props['accessibilityLabel']).toBe(
      `Xem tóm tắt trước họp cho ${event.title}`,
    );
    const style = briefBtn?.props['style'] as Record<string, unknown>;
    expect(Number(style['minHeight'])).toBeGreaterThanOrEqual(48);
    expect(Number(style['minWidth'])).toBeGreaterThanOrEqual(48);

    if (!briefBtn) throw new Error('Expected briefBtn');
    (briefBtn.props['onPress'] as () => void)();
    expect(onOpenBrief).toHaveBeenCalledTimes(1);
    expect(onOpenBrief).toHaveBeenCalledWith(event);
    driver.unmount();
  });

  it('PreMeetingBriefSheet loads live facts, disables Record CTA for viewer/recordingActive/offline/ended, and closes on auto-lock', async () => {
    runtimeHarness.briefFactsMock.mockResolvedValue(makeFacts());
    const onClose = vi.fn();
    const onRecordNow = vi.fn();
    const driver = createDriver(PreMeetingBriefSheet);
    const liveEvent = makeEvent({
      startsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      endsAt: new Date(Date.now() + 90 * 60_000).toISOString(),
    });

    let tree = driver.render({
      visible: true,
      event: liveEvent,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      isRecordingActive: false,
      onClose,
      onRecordNow,
    });
    tree = await driver.settle();

    const texts = collectAllText(tree);
    expect(texts).toContain('Tóm tắt trước họp');
    expect(texts).toContain('Công ty Minh Anh');
    expect(texts).toContain('150.000.000 VND');

    const recordCta = findByType(tree, stubComponents.PrimaryButton)[0];
    expect(recordCta?.props['label']).toBe('Ghi âm ngay');
    expect(recordCta?.props['disabled']).toBe(false);

    // Active recording disables CTA
    tree = driver.render({
      visible: true,
      event: liveEvent,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      isRecordingActive: true,
      onClose,
      onRecordNow,
    });
    expect(findByType(tree, stubComponents.PrimaryButton)[0]?.props['disabled']).toBe(true);

    // Ended event disables CTA and shows ended hint
    const endedEvent = makeEvent({
      startsAt: new Date(Date.now() - 90 * 60_000).toISOString(),
      endsAt: new Date(Date.now() - 30 * 60_000).toISOString(),
    });
    tree = driver.render({
      visible: true,
      event: endedEvent,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      isRecordingActive: false,
      onClose,
      onRecordNow,
    });
    expect(findByType(tree, stubComponents.PrimaryButton)[0]?.props['disabled']).toBe(true);
    expect(collectAllText(tree)).toContain('Cuộc họp này đã kết thúc.');

    // Offline read-only mode disables CTA and ignores stale cross-tenant cachedSnapshot
    const otherOrgSnap = { ...makeCachedSnapshot(), orgSlug: 'other-org' };
    tree = driver.render({
      visible: true,
      event: liveEvent,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: true,
      isRecordingActive: false,
      cachedSnapshot: otherOrgSnap,
      onClose,
      onRecordNow,
    });
    tree = await driver.settle();
    expect(findByType(tree, stubComponents.PrimaryButton)[0]?.props['disabled']).toBe(true);
    expect(collectAllText(tree)).toContain('Đang ngoại tuyến: không thể bắt đầu ghi âm mới.');
    expect(collectAllText(tree)).toContain(
      'Đang ngoại tuyến và chưa có ngữ cảnh nào được lưu trên máy.',
    );
    expect(collectAllText(tree).join(' ')).not.toContain('Chốt giá 150 triệu');

    // Viewer role disables CTA
    tree = driver.render({
      visible: true,
      event: liveEvent,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'viewer',
      locale: 'vi',
      isReadOnly: false,
      isRecordingActive: false,
      onClose,
      onRecordNow,
    });
    expect(findByType(tree, stubComponents.PrimaryButton)[0]?.props['disabled']).toBe(true);

    // Auto-lock / session lock clears & closes modal sheet
    runtimeHarness.sessionState = { status: 'locked', serverUrl: SERVER, orgSlug: ORG };
    for (const listener of runtimeHarness.listeners) listener();
    expect(onClose).toHaveBeenCalledTimes(1);
    driver.unmount();
  });

  it('PreRecordBriefCard revalidates cached party brief online via brief.facts, evicts denied cache, and renders cached fallback offline', async () => {
    // 1. Offline mode: uses cached published party context directly and toggles >= 48px
    runtimeHarness.cacheLoadMock.mockResolvedValue(makeCachedSnapshot());
    const driver = createDriver(PreRecordBriefCard);
    let tree = driver.render({
      agendaId: null,
      partyId: PARTY_1,
      partyName: 'Công ty Minh Anh',
      meetingTitle: '',
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: true,
    });
    tree = await driver.settle();

    const texts = collectAllText(tree);
    expect(texts).toContain('Tóm tắt trước họp');
    expect(texts).toContain('Công ty Minh Anh');
    expect(texts).toContain('- Chốt giá 150 triệu');
    expect(texts.join(' ')).not.toContain('SECRET DRAFT');

    const toggleBtn = findByType(tree, stubComponents.Pressable)[0];
    expect(toggleBtn?.props['accessibilityRole']).toBe('button');
    const style = toggleBtn?.props['style'] as Record<string, unknown>;
    expect(Number(style['minHeight'])).toBeGreaterThanOrEqual(48);
    expect(Number(style['minWidth'])).toBeGreaterThanOrEqual(48);
    driver.unmount();

    // 2. Online party-only mode: revalidates the exact matched cached meeting via meetings.get +
    // meetings.results.get; if the meeting is live-authorized, renders its exact published decisions
    const snap = makeCachedSnapshot();
    runtimeHarness.meetingGetMock.mockResolvedValueOnce(snap.details[MEETING_1]!.meeting);
    runtimeHarness.meetingResultsGetMock.mockResolvedValueOnce(snap.details[MEETING_1]!.results);
    const liveOnlineDriver = createDriver(PreRecordBriefCard);
    tree = liveOnlineDriver.render({
      agendaId: null,
      partyId: PARTY_1,
      partyName: 'Công ty Minh Anh',
      meetingTitle: '',
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
    });
    tree = await liveOnlineDriver.settle();
    expect(runtimeHarness.meetingGetMock).toHaveBeenCalledWith({ meetingId: MEETING_1 });
    expect(runtimeHarness.meetingResultsGetMock).toHaveBeenCalledWith({ meetingId: MEETING_1 });
    expect(collectAllText(tree)).toContain('- Chốt giá 150 triệu');
    liveOnlineDriver.unmount();

    // 3. Online party-only mode when reader was removed (404 NOT_FOUND under RLS):
    // evicts the stale meeting and never renders revoked cached decisions
    runtimeHarness.meetingGetMock.mockRejectedValueOnce(
      Object.assign(new Error('Not found'), { status: 404, code: 'NOT_FOUND' }),
    );
    const onlineDriver = createDriver(PreRecordBriefCard);
    tree = onlineDriver.render({
      agendaId: null,
      partyId: PARTY_1,
      partyName: 'Công ty Minh Anh',
      meetingTitle: '',
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
    });
    tree = await onlineDriver.settle();
    expect(runtimeHarness.cacheEvictMeetingMock).toHaveBeenCalledWith({
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      meetingId: MEETING_1,
    });
    expect(collectAllText(tree).join(' ')).not.toContain('Chốt giá 150 triệu');
    onlineDriver.unmount();

    // 4. Online party-only mode on transient server rate-limit (429): preserves offline cache,
    // does not display unverified cached decisions online, and exposes a retryable error state
    runtimeHarness.cacheEvictMeetingMock.mockClear();
    runtimeHarness.meetingGetMock.mockRejectedValueOnce(
      Object.assign(new Error('Too many requests'), { status: 429, code: 'RATE_LIMITED' }),
    );
    const transientDriver = createDriver(PreRecordBriefCard);
    tree = transientDriver.render({
      agendaId: null,
      partyId: PARTY_1,
      partyName: 'Công ty Minh Anh',
      meetingTitle: '',
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
    });
    tree = await transientDriver.settle();
    expect(runtimeHarness.cacheEvictMeetingMock).not.toHaveBeenCalled();
    expect(collectAllText(tree).join(' ')).not.toContain('Chốt giá 150 triệu');
    expect(
      findByType(tree, stubComponents.SecondaryButton).some(
        (b) => b.props['label'] === 'Thử lại',
      ),
    ).toBe(true);
    transientDriver.unmount();
  });

  it('PreRecordBriefCard does not re-fetch brief.facts when typing in meetingTitle and PreMeetingBriefSheet ignores cachedSnapshot churn', async () => {
    runtimeHarness.briefFactsMock.mockResolvedValue(makeFacts());
    const cardDriver = createDriver(PreRecordBriefCard);
    const baseCardProps = {
      agendaId: AGENDA_1,
      partyId: PARTY_1,
      partyName: 'Công ty Minh Anh',
      meetingTitle: 'Họp',
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member' as const,
      locale: 'vi' as const,
      isReadOnly: false,
    };
    cardDriver.render(baseCardProps);
    await cardDriver.settle();
    expect(runtimeHarness.briefFactsMock).toHaveBeenCalledTimes(1);

    cardDriver.render({ ...baseCardProps, meetingTitle: 'Họp chốt Q4' });
    await cardDriver.settle();
    cardDriver.render({ ...baseCardProps, meetingTitle: 'Họp chốt Q4 với Minh Anh' });
    await cardDriver.settle();
    expect(runtimeHarness.briefFactsMock).toHaveBeenCalledTimes(1);
    cardDriver.unmount();

    runtimeHarness.briefFactsMock.mockClear();
    const sheetDriver = createDriver(PreMeetingBriefSheet);
    const event = makeEvent();
    const onClose = vi.fn();
    const onRecordNow = vi.fn();
    sheetDriver.render({
      visible: true,
      event,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      isRecordingActive: false,
      cachedSnapshot: makeCachedSnapshot(),
      onClose,
      onRecordNow,
    });
    await sheetDriver.settle();
    expect(runtimeHarness.briefFactsMock).toHaveBeenCalledTimes(1);

    // Passing a refreshed snapshot reference must not re-fetch brief.facts
    sheetDriver.render({
      visible: true,
      event,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      isRecordingActive: false,
      cachedSnapshot: { ...makeCachedSnapshot(), savedAt: Date.now() + 1000 },
      onClose,
      onRecordNow,
    });
    await sheetDriver.settle();
    expect(runtimeHarness.briefFactsMock).toHaveBeenCalledTimes(1);
    sheetDriver.unmount();

    // Auth / module-disabled revocation in PreMeetingBriefSheet purges persisted meetingsCache
    runtimeHarness.briefFactsMock.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), { status: 401 }),
    );
    const onScopeRevoked = vi.fn();
    const revokeDriver = createDriver(PreMeetingBriefSheet);
    revokeDriver.render({
      visible: true,
      event,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      isRecordingActive: false,
      onClose: vi.fn(),
      onRecordNow: vi.fn(),
      onScopeRevoked,
    });
    await revokeDriver.settle();
    expect(runtimeHarness.cacheClearScopeMock).toHaveBeenCalledWith({
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
    });
    expect(onScopeRevoked).toHaveBeenCalledWith('auth');
    revokeDriver.unmount();
  });

  it('PostMeetingQuickFollowupBar gates drafts, shares/copies published recaps, hides approvals for viewer, and fences stale async callbacks', async () => {
    const shareText = vi.fn<SharePort['shareText']>(async () => 'shared');
    const copyText = vi.fn<SharePort['copyText']>(async () => true);
    const sharePort: SharePort = { shareText, copyText };
    const onOpenApprovals = vi.fn();

    const driver = createDriver(PostMeetingQuickFollowupBar);

    // 1. Unpublished draft gates Copy/Share
    const draftOnly = {
      draft: { summary: 'DRAFT ONLY', decisions: ['D1'], tainted: false },
      published: null,
      items: [],
    } as unknown as MeetingResults;
    let tree = driver.render({
      meetingId: MEETING_1,
      meetingTitle: 'Họp nội bộ',
      heldAtLabel: '24/12/2026',
      results: draftOnly,
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      accessRevoked: false,
      sharePort,
      onOpenApprovals,
    });
    expect(collectAllText(tree)).toContain('Xuất bản biên bản trước');
    const shareDraftBtn = findByType(tree, stubComponents.Pressable).find(
      (p) => p.props['testID'] === 'followup-share-button',
    );
    const copyDraftBtn = findByType(tree, stubComponents.Pressable).find(
      (p) => p.props['testID'] === 'followup-copy-button',
    );
    expect(shareDraftBtn?.props['disabled']).toBe(true);
    expect(copyDraftBtn?.props['disabled']).toBe(true);
    if (!shareDraftBtn || !copyDraftBtn) throw new Error('Expected draft buttons');
    (shareDraftBtn.props['onPress'] as () => void)();
    (copyDraftBtn.props['onPress'] as () => void)();
    expect(shareText).not.toHaveBeenCalled();
    expect(copyText).not.toHaveBeenCalled();

    // 2. Published minutes: 48px targets, Share/Copy invoke sharePort, Approvals jumps for member
    tree = driver.render({
      meetingId: MEETING_1,
      meetingTitle: 'Họp chốt Minh Anh',
      heldAtLabel: '24/12/2026 09:00',
      results: makePublishedResults(),
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: true,
      accessRevoked: false,
      sharePort,
      onOpenApprovals,
    });
    const buttons = findByType(tree, stubComponents.Pressable);
    expect(buttons).toHaveLength(3);
    for (const btn of buttons) {
      expect(btn.props['accessibilityRole']).toBe('button');
      const style = btn.props['style'] as Record<string, unknown>;
      expect(Number(style['minHeight'])).toBeGreaterThanOrEqual(48);
      expect(Number(style['minWidth'])).toBeGreaterThanOrEqual(48);
    }
    const copyBtn = buttons.find((p) => p.props['testID'] === 'followup-copy-button');
    const approvalsBtn = buttons.find((p) => p.props['testID'] === 'followup-approvals-button');
    if (!copyBtn || !approvalsBtn) throw new Error('Expected copy and approvals buttons');
    (copyBtn.props['onPress'] as () => void)();
    tree = await driver.settle();
    expect(copyText).toHaveBeenCalledTimes(1);
    const copiedPayload = copyText.mock.calls[0]?.[0] ?? '';
    expect(copiedPayload).toContain('Chốt giá 150 triệu');
    expect(copiedPayload).not.toContain('SECRET DRAFT');
    expect(copiedPayload).not.toContain('https://evil.test');
    expect(collectAllText(tree)).toContain('Đã sao chép nội dung theo sát.');

    (approvalsBtn.props['onPress'] as () => void)();
    expect(onOpenApprovals).toHaveBeenCalledTimes(1);

    // 3. Viewer role hides "Mở hàng đợi duyệt"
    tree = driver.render({
      meetingId: MEETING_1,
      meetingTitle: 'Họp chốt Minh Anh',
      heldAtLabel: '24/12/2026 09:00',
      results: makePublishedResults(),
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'viewer',
      locale: 'vi',
      isReadOnly: false,
      accessRevoked: false,
      sharePort,
      onOpenApprovals,
    });
    const viewerApprovalsBtn = findByType(tree, stubComponents.Pressable).find(
      (p) => p.props['testID'] === 'followup-approvals-button',
    );
    expect(viewerApprovalsBtn).toBeUndefined();

    // 4. Epoch bump while copy is pending prevents stale feedback state update
    let resolvePendingCopy!: (ok: boolean) => void;
    copyText.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolvePendingCopy = resolve; }),
    );
    tree = driver.render({
      meetingId: MEETING_1,
      meetingTitle: 'Họp chốt Minh Anh',
      heldAtLabel: '24/12/2026 09:00',
      results: makePublishedResults(),
      serverUrl: SERVER,
      orgSlug: ORG,
      userId: USER_1,
      role: 'member',
      locale: 'vi',
      isReadOnly: false,
      accessRevoked: false,
      sharePort,
      onOpenApprovals,
    });
    const copyBtn2 = findByType(tree, stubComponents.Pressable).find(
      (p) => p.props['testID'] === 'followup-copy-button',
    );
    if (!copyBtn2) throw new Error('Expected copyBtn2');
    (copyBtn2.props['onPress'] as () => void)();
    runtimeHarness.epoch += 1;
    for (const listener of runtimeHarness.listeners) listener();
    resolvePendingCopy(true);
    tree = await driver.settle();
    expect(collectAllText(tree)).not.toContain('Đã sao chép nội dung theo sát.');

    driver.unmount();
    expect(hookDriver.postUnmountSetStates).toBe(0);
  });
});

describe('Static Hermes-safety, SPDX, zero em-dash, and wiring invariants (#12446)', () => {
  const newFiles = [
    'src/screens/meetings/i18n-pre-brief-followup.ts',
    'src/screens/meetings/pre-brief-followup-model.ts',
    'src/screens/meetings/PreMeetingBriefSheet.tsx',
    'src/screens/meetings/PostMeetingQuickFollowupBar.tsx',
  ] as const;

  const forbiddenRegexTokens = [
    `\\${'p'}{`,
    `\\${'P'}{`,
    `(?<${'='}`,
    `(?<${'!'}`,
  ] as const;

  it('enforces SPDX headers, zero Hermes-unsafe regexes, zero em dashes, zero contract imports, and zero coworker chat buttons', () => {
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const relPath of newFiles) {
      const src = readFileSync(join(MOBILE_ROOT, relPath), 'utf8');
      expect(src.split('\n')[0], `${relPath} SPDX header`).toBe(
        '// SPDX-License-Identifier: AGPL-3.0-only',
      );
      for (const token of forbiddenRegexTokens) {
        expect(src, `${relPath} forbidden Hermes token ${token}`).not.toContain(token);
      }
      expect(src, `${relPath} em dash`).not.toContain('\u2014');
      expect(src, `${relPath} contract import`).not.toContain(forbiddenContract);
      expect(src, `${relPath} console log`).not.toMatch(/\bconsole\.(?:log|warn|error|info|debug)\b/);
      expect(src, `${relPath} coworker chat button`).not.toMatch(
        /\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/,
      );
    }
  });

  it('verifies end-to-end wiring across HomeScreen, MeetingsListScreen, RecordMeetingScreen, and MeetingDetailScreen', () => {
    const screensSrc = readFileSync(join(MOBILE_ROOT, 'src/ui/screens.tsx'), 'utf8');
    const listSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/MeetingsListScreen.tsx'), 'utf8');
    const recordSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/RecordMeetingScreen.tsx'), 'utf8');
    const detailSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'), 'utf8');

    expect(screensSrc).toContain("onOpenApprovals={() => setActiveTab('approvals')}");
    expect(listSrc).toContain('PreMeetingBriefSheet');
    expect(listSrc).toContain('onOpenBrief=');
    expect(listSrc).toContain('onOpenApprovals={onOpenApprovals}');
    expect(listSrc).toMatch(/onScopeRevoked=\{[\s\S]*meetingsCache\.clearScope[\s\S]*clearRevokedMeetingsQueries/);
    expect(recordSrc).toContain('PreRecordBriefCard');
    expect(detailSrc).toContain('PostMeetingQuickFollowupBar');
    expect(detailSrc).toContain('onOpenApprovals={onOpenApprovals}');
  });
});
