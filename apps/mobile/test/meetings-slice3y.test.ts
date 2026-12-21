// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit, behavioral, and hygiene tests for Mobile Meetings Slice 3y (#9817, Refs #4889):
// (1) Overdue Action-Item Reminder Composer (Zalo 2,000-char cap, AI-off deterministic draft, optional Vy words),
// (2) Speaker Talk-Time & Speaking Style Card (strictly factual metrics, talk-time share, WPM null handling, copy text),
// (3) Owner/Admin Meetings Governance (Org Glossary CRUD up to 60 terms, PII validation, Org Minutes Links RLS nulling),
// (4) Strict role gates (viewer -> 0 RPCs; member -> 0 owner/admin RPCs), confirmation gates, offline/AI-off,
//     domain errors (`GLOSSARY_*`, `VY_NOT_ALLOWED`), 401 escalation vs 403 FORBIDDEN,
// (5) React Query prefix eviction (`overdue-items`, `speaking-style`, `glossary`, `org-minutes-links`),
// (6) Source hygiene (zero em dashes, zero contract-package mentions in src/**, independent seq refs, Vy-only rule,
//     exact Vietnamese glossary privacy notice) and VI/EN i18n parity.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import { createTranslator, MESSAGES } from '../src/i18n.ts';
import type { SharePort } from '../src/platform/share.ts';
import {
  addOrgGlossaryTerm,
  loadMeetingOverdueItems,
  loadMeetingReminderWords,
  loadMeetingSpeakingStyle,
  loadOrgGlossaryTerms,
  loadOrgMinutesLinksGovernance,
  removeOrgGlossaryTerm,
  setOrgMinutesLinkSwitch,
  updateOrgGlossaryTerm,
} from '../src/screens/meetings/actions.ts';
import {
  clearRevokedMeetingsQueries,
  evictNotFoundMeetingQueries,
  invalidateMeetingQueriesAfterRedaction,
  safeMeetingErrorKey,
} from '../src/screens/meetings/model.ts';
import {
  attachSpeakerTalkShares,
  buildMeetingReminderDraft,
  canManageOrgMeetingsAdmin,
  canViewOverdueReminderCard,
  canViewSpeakingStyleCard,
  computeDaysOverdue,
  filterGlossaryTerms,
  filterOrgMinutesLinks,
  formatReminderDay,
  formatSpeakingClock,
  formatSpeakingPercent,
  formatSpeakingStylePlainText,
  GLOSSARY_TERM_MAX,
  GLOSSARY_TERMS_MAX,
  glossaryTermProblem,
  REMINDER_ITEMS_MAX,
  REMINDER_MAX_CHARS,
  reminderLateOf,
  sanitizeGlossaryTerms,
  sanitizeOrgMinutesLinks,
  sanitizeOverdueItems,
  sanitizeReminderShareText,
  sanitizeReminderWording,
  sanitizeSpeakingStyle,
  sortSpeakingStyleSpeakers,
  summarizeOrgMinutesLinks,
  validateGlossaryTermInput,
  type ReminderOverdueItems,
  type SpeakerStyle,
  type SpeakingStyle,
} from '../src/screens/meetings/slice3y-model.ts';
import { SERVER } from './helpers.ts';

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

interface RegisteredOverdueQuery {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
  enabled: boolean;
}

interface MockOverdueQueryState {
  data: ReminderOverdueItems | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error:
    | (Error & {
        reason?: string;
        retryAfterSeconds?: number | null;
        epoch?: number;
      })
    | null;
  refetch: ReturnType<typeof vi.fn>;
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

const queryHarness = vi.hoisted(() => ({
  registered: null as RegisteredOverdueQuery | null,
  state: {
    data: undefined as ReminderOverdueItems | undefined,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  } as MockOverdueQueryState,
}));

const actionsOverride = vi.hoisted(() => ({
  loadMeetingOverdueItems: null as ((...args: unknown[]) => unknown) | null,
  loadMeetingReminderWords: null as ((...args: unknown[]) => unknown) | null,
}));

const stubComponents = vi.hoisted(() => {
  const View = (props: Record<string, unknown>) => props;
  const Text = (props: Record<string, unknown>) => props;
  const TextInput = (props: Record<string, unknown>) => props;
  const Pressable = (props: Record<string, unknown>) => props;
  const ActivityIndicator = (props: Record<string, unknown>) => props;
  const Badge = (props: Record<string, unknown>) => props;
  const Banner = (props: Record<string, unknown>) => props;
  const Body = (props: Record<string, unknown>) => props;
  const ChoiceChip = (props: Record<string, unknown>) => props;
  const PrimaryButton = (props: Record<string, unknown>) => props;
  const SecondaryButton = (props: Record<string, unknown>) => props;
  const SectionHeading = (props: Record<string, unknown>) => props;
  return {
    View,
    Text,
    TextInput,
    Pressable,
    ActivityIndicator,
    Badge,
    Banner,
    Body,
    ChoiceChip,
    PrimaryButton,
    SecondaryButton,
    SectionHeading,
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
  const mockQueryClient = {
    removeQueries: vi.fn(),
    cancelQueries: vi.fn(async () => undefined),
    invalidateQueries: vi.fn(async () => undefined),
  } as unknown as QueryClient;
  return {
    ...actual,
    useQueryClient: () => mockQueryClient,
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
  Pressable: stubComponents.Pressable,
  Text: stubComponents.Text,
  TextInput: stubComponents.TextInput,
  View: stubComponents.View,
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
  ChoiceChip: stubComponents.ChoiceChip,
  PrimaryButton: stubComponents.PrimaryButton,
  SecondaryButton: stubComponents.SecondaryButton,
  SectionHeading: stubComponents.SectionHeading,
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

vi.mock('../src/screens/meetings/actions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/meetings/actions.ts')>();
  return {
    ...actual,
    loadMeetingOverdueItems: (...args: Parameters<typeof actual.loadMeetingOverdueItems>) =>
      actionsOverride.loadMeetingOverdueItems
        ? actionsOverride.loadMeetingOverdueItems(...args)
        : actual.loadMeetingOverdueItems(...args),
    loadMeetingReminderWords: (...args: Parameters<typeof actual.loadMeetingReminderWords>) =>
      actionsOverride.loadMeetingReminderWords
        ? actionsOverride.loadMeetingReminderWords(...args)
        : actual.loadMeetingReminderWords(...args),
  };
});

const { OverdueReminderCard } = await import(
  '../src/screens/meetings/OverdueReminderCard.tsx'
);

type OverdueCardProps = Parameters<typeof OverdueReminderCard>[0];
const trVi = createTranslator('vi');

const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000301';
const TERM_1 = '00000000-0000-4000-8000-000000000401';
const TERM_2 = '00000000-0000-4000-8000-000000000402';
const LINK_1 = '00000000-0000-4000-8000-000000000501';
const LINK_2 = '00000000-0000-4000-8000-000000000502';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function makeDomainError(code: string, status = 422): Error {
  return Object.assign(new Error(code), { code, status });
}

describe('Slice 3y: Overdue Action-Item Reminder Composer (#9817)', () => {
  it('gates visibility to non-viewer readers on published, non-restricted, non-revoked minutes', () => {
    expect(canViewOverdueReminderCard({ role: 'member', hasPublishedMinutes: true })).toBe(true);
    expect(canViewOverdueReminderCard({ role: 'owner', hasPublishedMinutes: true })).toBe(true);
    expect(canViewOverdueReminderCard({ role: 'viewer', hasPublishedMinutes: true })).toBe(false);
    expect(canViewOverdueReminderCard({ role: 'owner', hasPublishedMinutes: false })).toBe(false);
    expect(
      canViewOverdueReminderCard({
        role: 'admin',
        hasPublishedMinutes: true,
        resultsRestricted: true,
      }),
    ).toBe(false);
    expect(
      canViewOverdueReminderCard({
        role: 'admin',
        hasPublishedMinutes: true,
        accessRevoked: true,
      }),
    ).toBe(false);
  });

  it('builds Zalo-safe drafts without truncating, strips control/bidi/braces/UUIDs, and computes lateness buckets', () => {
    expect(formatReminderDay('2026-12-31')).toBe('31/12/2026');
    expect(formatReminderDay('2024-02-29')).toBe('29/02/2024');
    expect(formatReminderDay('2026-02-30')).toBeNull();
    expect(formatReminderDay('not-a-date')).toBeNull();

    const now = new Date('2026-12-18T12:00:00+07:00');
    expect(computeDaysOverdue('2026-12-16', now)).toBe(2);
    expect(computeDaysOverdue('2026-12-10', now)).toBe(8);
    expect(computeDaysOverdue('2026-11-20', now)).toBe(28);
    expect(computeDaysOverdue('2026-12-25', now)).toBe(0);

    expect(reminderLateOf(0)).toBe('days');
    expect(reminderLateOf(3)).toBe('days');
    expect(reminderLateOf(4)).toBe('week');
    expect(reminderLateOf(10)).toBe('week');
    expect(reminderLateOf(11)).toBe('weeks');

    const labels = {
      greeting: 'Chào anh/chị,',
      line: (title: string, due: string) => `Em xin nhắc việc "${title}" (hạn ${due}).`,
      closing: 'Anh/chị xem giúp em nhé.',
    };

    const draft = buildMeetingReminderDraft({
      title: `Gửi\u202E báo giá {name} ${ITEM_1}`,
      dueOn: '2026-12-10',
      labels,
    });
    expect(draft.ok).toBe(true);
    expect(draft.fits).toBe(true);
    expect(draft.text).not.toContain('\u202E');
    expect(draft.text).not.toContain('{');
    expect(draft.text).not.toContain('}');
    expect(draft.text).not.toMatch(UUID_RE);
    expect(draft.text).toContain('10/12/2026');

    // Never truncates when exceeding REMINDER_MAX_CHARS (2000): reports fits=false
    const overLimit = buildMeetingReminderDraft({
      title: 'A'.repeat(REMINDER_MAX_CHARS),
      dueOn: '2026-12-10',
      labels,
    });
    expect(overLimit.ok).toBe(true);
    expect(overLimit.fits).toBe(false);
    expect(overLimit.length).toBeGreaterThan(REMINDER_MAX_CHARS);

    // Invalid date returns ok=false
    expect(
      buildMeetingReminderDraft({ title: 'Valid task', dueOn: '2026-02-30', labels }).ok,
    ).toBe(false);

    // User-edited share text sanitizer preserves paragraph breaks while stripping bidi/braces/UUIDs
    const edited = sanitizeReminderShareText(
      `Chào anh/chị,\n\nEm nhắc việc\u202E ${MEETING_1} {contact}\n\n\nCảm ơn!`,
    );
    expect(edited).toBe('Chào anh/chị,\n\nEm nhắc việc contact\n\nCảm ơn!');
    expect(edited).not.toMatch(UUID_RE);
  });

  it('sanitizes overdueItems (max 50, dedupe) and reminder wording invariants', () => {
    const many = Array.from({ length: REMINDER_ITEMS_MAX + 5 }, (_, i) => ({
      itemId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      title: `Task ${i + 1}`,
      dueOn: '2026-12-01',
    }));
    const sanitized = sanitizeOverdueItems({ meetingId: MEETING_1, items: many }, MEETING_1);
    expect(sanitized?.items).toHaveLength(REMINDER_ITEMS_MAX);

    expect(
      sanitizeReminderWording({
        ai: 'used',
        words: { greeting: 'Xin chào\u200B,', closing: 'Cảm ơn nhiều.' },
      }),
    ).toEqual({
      ai: 'used',
      words: { greeting: 'Xin chào ,', closing: 'Cảm ơn nhiều.' },
    });
    // Missing words on ai='used' degrades safely to 'failed'
    expect(sanitizeReminderWording({ ai: 'used', words: null })).toEqual({
      ai: 'failed',
      words: null,
    });
    expect(sanitizeReminderWording({ ai: 'budget', words: null })).toEqual({
      ai: 'budget',
      words: null,
    });
    expect(sanitizeReminderWording({ ai: 'unknown', words: null })).toBeNull();
  });
});

describe('Slice 3y: Speaker Talk-Time & Speaking Style Card (#9817)', () => {
  it('gates visibility, computes talk shares, sorts, handles null WPM, and formats strictly factual text with zero UUIDs', () => {
    expect(canViewSpeakingStyleCard({ role: 'member', hasTranscript: true })).toBe(true);
    expect(canViewSpeakingStyleCard({ role: 'viewer', hasTranscript: true })).toBe(false);
    expect(canViewSpeakingStyleCard({ role: 'owner', hasTranscript: false })).toBe(false);
    expect(
      canViewSpeakingStyleCard({ role: 'owner', hasTranscript: true, accessRevoked: true }),
    ).toBe(false);

    const style = sanitizeSpeakingStyle(
      {
        meetingId: MEETING_1.toUpperCase(),
        stage: 'draft',
        speakers: [
          {
            speaker: `Minh An ${MEETING_1}`,
            seconds: 150,
            words: 300,
            wordsPerMinute: 120,
            fillerWords: 6,
            fillerShare: 0.02,
            fillerTop: [
              { word: 'ờm', count: 4 },
              { word: 'à', count: 2 },
              { word: 'thì là', count: 1 },
              { word: 'overflow', count: 1 },
            ],
            longestStretchSeconds: 45,
          },
          {
            speaker: 'Lan Chi',
            seconds: 50,
            words: 15,
            wordsPerMinute: null,
            fillerWords: 2,
            fillerShare: 0.133,
            fillerTop: [{ word: 'ừm', count: 2 }],
            longestStretchSeconds: 50,
          },
        ],
      },
      MEETING_1,
    );
    expect(style).not.toBeNull();
    expect(style!.meetingId).toBe(MEETING_1);
    expect(style!.speakers[0]?.fillerTop).toHaveLength(3);

    const shares = attachSpeakerTalkShares(style!.speakers);
    expect(shares[0]?.talkShare).toBeCloseTo(0.75, 5);
    expect(shares[1]?.talkShare).toBeCloseTo(0.25, 5);

    expect(sortSpeakingStyleSpeakers(style!.speakers, 'fillers')[0]?.speaker).toBe('Lan Chi');
    expect(sortSpeakingStyleSpeakers(style!.speakers, 'stretch')[0]?.speaker).toBe('Lan Chi');
    expect(sortSpeakingStyleSpeakers(style!.speakers, 'wpm')[0]?.speaker).toContain('Minh An');
    expect(formatSpeakingClock(65)).toBe('1:05');
    expect(formatSpeakingClock(3665)).toBe('1:01:05');
    expect(formatSpeakingPercent(0.125, 'en')).toBe('12.5%');

    const textVi = formatSpeakingStylePlainText({
      meetingTitle: `Họp tuần ${MEETING_1}`,
      style: style!,
      locale: 'vi',
    });
    expect(textVi).not.toBeNull();
    expect(textVi!).not.toMatch(UUID_RE);
    expect(textVi!).toContain('chưa đủ thời lượng');
    expect(textVi!).toContain('120 từ/phút');
    expect(textVi!).toContain('không chấm điểm');

    const textEn = formatSpeakingStylePlainText({
      meetingTitle: 'Weekly Sync',
      style: style!,
      locale: 'en',
    });
    expect(textEn!).toContain('not enough talk time');
    expect(textEn!).toContain('120 wpm');
    expect(textEn!).toContain('no personal score or judgment');
  });
});

describe('Slice 3y: Owner/Admin Meetings Governance (Glossary & Org Minutes Links) (#9817)', () => {
  it('restricts governance strictly to owner/admin and mirrors glossaryTermProblem validation', () => {
    expect(canManageOrgMeetingsAdmin({ role: 'owner' })).toBe(true);
    expect(canManageOrgMeetingsAdmin({ role: 'admin' })).toBe(true);
    expect(canManageOrgMeetingsAdmin({ role: 'member' })).toBe(false);
    expect(canManageOrgMeetingsAdmin({ role: 'viewer' })).toBe(false);

    expect(glossaryTermProblem('')).toBe('empty');
    expect(glossaryTermProblem('a'.repeat(GLOSSARY_TERM_MAX + 1))).toBe('too-long');
    expect(glossaryTermProblem('1234')).toBe('no-letter');
    expect(glossaryTermProblem('team@example.com')).toBe('contact-or-url');
    expect(glossaryTermProblem('team\uFF20example.org')).toBe('contact-or-url');
    expect(glossaryTermProblem('https://example.test/doc')).toBe('contact-or-url');
    expect(glossaryTermProblem('www.example.net')).toBe('contact-or-url');
    expect(glossaryTermProblem('MST 01234')).toBe('too-many-digits');
    expect(glossaryTermProblem('VAT 8%')).toBeNull();
    expect(glossaryTermProblem('Ludy OS 2026')).toBeNull();

    // Astral emoji counted as 1 code point each
    expect(glossaryTermProblem(`A${'🏢'.repeat(GLOSSARY_TERM_MAX - 1)}`)).toBeNull();
    expect(glossaryTermProblem(`A${'🏢'.repeat(GLOSSARY_TERM_MAX)}`)).toBe('too-long');

    const existing = [
      {
        id: TERM_1,
        term: 'Ludy OS',
        createdAt: '2026-12-18T05:00:00.000Z',
        updatedAt: '2026-12-18T05:00:00.000Z',
      },
      {
        id: TERM_2,
        term: 'SKU',
        createdAt: '2026-12-18T05:01:00.000Z',
        updatedAt: '2026-12-18T05:01:00.000Z',
      },
    ];
    expect(validateGlossaryTermInput('ludy os', existing)).toEqual({
      ok: false,
      problem: 'duplicate',
    });
    // Editing self allows case-only refinement
    expect(validateGlossaryTermInput('LUDY OS', existing, TERM_1)).toEqual({
      ok: true,
      term: 'LUDY OS',
    });
    expect(filterGlossaryTerms(existing, 'sku')).toHaveLength(1);

    // Caps at GLOSSARY_TERMS_MAX (60)
    const sixtyFive = Array.from({ length: GLOSSARY_TERMS_MAX + 5 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      term: `Term ${i + 1}`,
      createdAt: '2026-12-18T05:00:00.000Z',
      updatedAt: '2026-12-18T05:00:00.000Z',
    }));
    expect(sanitizeGlossaryTerms({ terms: sixtyFive })?.terms).toHaveLength(GLOSSARY_TERMS_MAX);
  });

  it('strictly enforces RLS nulling of meetingTitle, views, and firstViewedAt when canOpenMeeting is false', () => {
    const parsed = sanitizeOrgMinutesLinks({
      items: [
        {
          id: LINK_1,
          meetingId: MEETING_1,
          meetingTitle: 'Họp kế hoạch quý',
          canOpenMeeting: true,
          createdByName: 'Minh An',
          createdAt: '2026-12-18T05:00:00.000Z',
          expiresAt: '2027-01-17T05:00:00.000Z',
          views: 4,
          firstViewedAt: '2026-12-18T06:00:00.000Z',
        },
        {
          id: LINK_2,
          meetingId: MEETING_2,
          // Even if a rogue payload attempted to attach title/views while canOpenMeeting=false, client sanitizer nulls them!
          meetingTitle: 'Should never leak',
          canOpenMeeting: false,
          createdByName: 'Lan Chi',
          createdAt: '2026-12-18T05:05:00.000Z',
          expiresAt: '2027-01-17T05:05:00.000Z',
          views: 99,
          firstViewedAt: '2026-12-18T06:10:00.000Z',
        },
      ],
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.items[0]?.meetingTitle).toBe('Họp kế hoạch quý');
    expect(parsed!.items[0]?.views).toBe(4);
    expect(parsed!.items[1]?.canOpenMeeting).toBe(false);
    expect(parsed!.items[1]?.meetingTitle).toBeNull();
    expect(parsed!.items[1]?.views).toBeNull();
    expect(parsed!.items[1]?.firstViewedAt).toBeNull();

    expect(summarizeOrgMinutesLinks(parsed!.items)).toEqual({
      total: 2,
      readable: 1,
      privateCount: 1,
    });
    expect(filterOrgMinutesLinks(parsed!.items, 'readable')).toHaveLength(1);
    expect(filterOrgMinutesLinks(parsed!.items, 'private')).toHaveLength(1);
  });
});

describe('Slice 3y: Strict role gates, offline/AI-off guards, and error mappings (#9817)', () => {
  it('fires ZERO RPCs for viewer on all 9 wrappers, ZERO RPCs for member on all 6 admin wrappers, and enforces offline/AI-off/confirmation', async () => {
    const spy = vi.fn(async () => {
      throw new Error('RPC must never be called');
    });
    const client = {
      meetings: {
        reminder: { overdueItems: spy, words: spy },
        speakingStyle: { get: spy },
        glossary: { list: spy, add: spy, update: spy, remove: spy },
        minutesLink: { switch: { get: spy, set: spy }, orgList: spy },
      },
    } as unknown as LudyClient;

    // Viewer: ZERO RPCs across all 9 wrappers
    expect(
      await loadMeetingOverdueItems(
        { client },
        { meetingId: MEETING_1, role: 'viewer', hasPublishedMinutes: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingReminderWords(
        { client },
        { late: 'days', language: 'vi', role: 'viewer', aiEnabled: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingSpeakingStyle(
        { client },
        { meetingId: MEETING_1, role: 'viewer', hasTranscript: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(await loadOrgGlossaryTerms({ client }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(await addOrgGlossaryTerm({ client }, { term: 'Ludy OS', role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(
      await updateOrgGlossaryTerm({ client }, { termId: TERM_1, term: 'SKU', role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await removeOrgGlossaryTerm({ client }, { termId: TERM_1, role: 'viewer', confirmed: true }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(await loadOrgMinutesLinksGovernance({ client }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(
      await setOrgMinutesLinkSwitch({ client }, { enabled: true, role: 'viewer', confirmed: true }),
    ).toEqual({ ok: false, reason: 'viewer' });

    // Member: ZERO RPCs across all 6 owner/admin governance wrappers
    expect(await loadOrgGlossaryTerms({ client }, { role: 'member' })).toEqual({
      ok: false,
      reason: 'auth',
    });
    expect(await addOrgGlossaryTerm({ client }, { term: 'Ludy OS', role: 'member' })).toEqual({
      ok: false,
      reason: 'auth',
    });
    expect(
      await updateOrgGlossaryTerm({ client }, { termId: TERM_1, term: 'SKU', role: 'member' }),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await removeOrgGlossaryTerm({ client }, { termId: TERM_1, role: 'member', confirmed: true }),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(await loadOrgMinutesLinksGovernance({ client }, { role: 'member' })).toEqual({
      ok: false,
      reason: 'auth',
    });
    expect(
      await setOrgMinutesLinkSwitch({ client }, { enabled: true, role: 'member', confirmed: true }),
    ).toEqual({ ok: false, reason: 'auth' });

    // Confirmation gates
    expect(
      await removeOrgGlossaryTerm({ client }, { termId: TERM_1, role: 'owner', confirmed: false }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      await setOrgMinutesLinkSwitch({ client }, { enabled: false, role: 'admin', confirmed: false }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    // AI-off: reminder.words skips RPC cleanly
    expect(
      await loadMeetingReminderWords(
        { client },
        { late: 'week', language: 'en', role: 'member', aiEnabled: false },
      ),
    ).toEqual({ ok: true, value: { ai: 'off', words: null } });

    // Offline: zero RPCs
    expect(
      await addOrgGlossaryTerm({ client, isOffline: true }, { term: 'Ludy OS', role: 'owner' }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadMeetingSpeakingStyle(
        { client, isOffline: true },
        { meetingId: MEETING_1, role: 'member', hasTranscript: true },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(spy).not.toHaveBeenCalled();
  });

  it('executes happy paths and maps Glossary/Vy domain errors, 403 FORBIDDEN, and 401 UNAUTHENTICATED cleanly', async () => {
    const onKernelError = vi.fn();

    const okClient = {
      meetings: {
        reminder: {
          overdueItems: async () => ({
            meetingId: MEETING_1,
            items: [{ itemId: ITEM_1, title: 'Chốt hợp đồng', dueOn: '2026-12-01' }],
          }),
          words: async () => ({
            ai: 'used' as const,
            words: { greeting: 'Chào anh/chị,', closing: 'Cảm ơn anh/chị.' },
          }),
        },
        speakingStyle: {
          get: async () => ({
            meetingId: MEETING_1,
            stage: 'published' as const,
            speakers: [
              {
                speaker: 'Minh An',
                seconds: 60,
                words: 120,
                wordsPerMinute: 120,
                fillerWords: 1,
                fillerShare: 1 / 120,
                fillerTop: [{ word: 'à', count: 1 }],
                longestStretchSeconds: 25,
              },
            ],
          }),
        },
        glossary: {
          list: async () => ({
            terms: [
              {
                id: TERM_1,
                term: 'Ludy OS',
                createdAt: '2026-12-18T05:00:00.000Z',
                updatedAt: '2026-12-18T05:00:00.000Z',
              },
            ],
          }),
          add: async () => ({ termId: TERM_2 }),
          update: async () => ({ termId: TERM_1 }),
          remove: async () => ({ termId: TERM_1 }),
        },
        minutesLink: {
          switch: {
            get: async () => ({ enabled: true }),
            set: async ({ enabled }: { enabled: boolean }) => ({ enabled }),
          },
          orgList: async () => ({
            items: [
              {
                id: LINK_1,
                meetingId: MEETING_1,
                meetingTitle: null,
                canOpenMeeting: false,
                createdByName: 'Minh An',
                createdAt: '2026-12-18T05:00:00.000Z',
                expiresAt: '2027-01-17T05:00:00.000Z',
                views: null,
                firstViewedAt: null,
              },
            ],
          }),
        },
      },
    } as unknown as LudyClient;

    expect(
      (
        await loadMeetingOverdueItems(
          { client: okClient },
          { meetingId: MEETING_1, role: 'member', hasPublishedMinutes: true },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await loadMeetingReminderWords(
          { client: okClient },
          { late: 'days', language: 'vi', role: 'member', aiEnabled: true },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await loadMeetingSpeakingStyle(
          { client: okClient },
          { meetingId: MEETING_1, role: 'member', hasTranscript: true },
        )
      ).ok,
    ).toBe(true);
    expect((await loadOrgGlossaryTerms({ client: okClient }, { role: 'owner' })).ok).toBe(true);
    expect(
      (await addOrgGlossaryTerm({ client: okClient }, { term: 'SKU', role: 'admin' })).ok,
    ).toBe(true);
    expect(
      (
        await updateOrgGlossaryTerm(
          { client: okClient },
          { termId: TERM_1, term: 'Ludy Cloud', role: 'owner' },
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await removeOrgGlossaryTerm(
          { client: okClient },
          { termId: TERM_1, role: 'owner', confirmed: true },
        )
      ).ok,
    ).toBe(true);
    const gov = await loadOrgMinutesLinksGovernance({ client: okClient }, { role: 'owner' });
    expect(gov.ok).toBe(true);
    if (gov.ok) {
      expect(gov.value.enabled).toBe(true);
      expect(gov.value.items[0]?.meetingTitle).toBeNull();
    }
    const switched = await setOrgMinutesLinkSwitch(
      { client: okClient },
      { enabled: false, role: 'admin', confirmed: true },
    );
    expect(switched).toEqual({ ok: true, value: { enabled: false } });

    // Domain errors
    const domainCases: Array<[string, number, string, string]> = [
      ['GLOSSARY_TERM_TAKEN', 409, 'glossary-term-taken', 'meetings.admin.glossary.error.taken'],
      [
        'GLOSSARY_TERM_NOT_FOUND',
        404,
        'glossary-term-not-found',
        'meetings.admin.glossary.error.notFound',
      ],
      ['GLOSSARY_MAX', 422, 'glossary-max', 'meetings.admin.glossary.error.max'],
      ['VY_NOT_ALLOWED', 403, 'vy-not-allowed', 'meetings.detail.vy.error.notAllowed'],
      ['MINUTES_LINK_NOT_FOUND', 404, 'minutes-link-not-found', 'meetings.minutesLink.error.notFound'],
    ];
    for (const [code, status, expectedReason, expectedKey] of domainCases) {
      const errClient = {
        meetings: {
          glossary: {
            add: async () => {
              throw makeDomainError(code, status);
            },
          },
        },
      } as unknown as LudyClient;
      const outcome = await addOrgGlossaryTerm(
        { client: errClient, onKernelError },
        { term: 'Ludy OS', role: 'owner' },
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.reason).toBe(expectedReason);
        expect(safeMeetingErrorKey(outcome.reason)).toBe(expectedKey);
      }
    }
    expect(onKernelError).not.toHaveBeenCalled();

    // 403 FORBIDDEN maps cleanly without invoking 401 session revocation
    const forbiddenClient = {
      meetings: {
        glossary: {
          list: async () => {
            throw makeDomainError('FORBIDDEN', 403);
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await loadOrgGlossaryTerms({ client: forbiddenClient, onKernelError }, { role: 'admin' }),
    ).toEqual({ ok: false, reason: 'auth', code: 'FORBIDDEN' });
    expect(onKernelError).not.toHaveBeenCalled();

    // 401 UNAUTHENTICATED escalates via onKernelError
    const unauthErr = makeDomainError('UNAUTHENTICATED', 401);
    const unauthClient = {
      meetings: {
        speakingStyle: {
          get: async () => {
            throw unauthErr;
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await loadMeetingSpeakingStyle(
        { client: unauthClient, onKernelError },
        { meetingId: MEETING_1, role: 'member', hasTranscript: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(onKernelError).toHaveBeenCalledTimes(1);
    expect(onKernelError).toHaveBeenCalledWith(unauthErr);
  });
});

describe('Slice 3y: Cache eviction, source hygiene & VI/EN i18n parity (#9817)', () => {
  it('evicts overdue-items, speaking-style, glossary, and org-minutes-links cleanly without touching other tenants', async () => {
    const qc = new QueryClient();
    const kOverdue = ['meetings', 'overdue-items', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kStyle = ['meetings', 'speaking-style', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kGlossary = ['meetings', 'glossary', SERVER, ORG_A, USER_1] as const;
    const kOrgLinks = ['meetings', 'org-minutes-links', SERVER, ORG_A, USER_1] as const;
    const kSiblingOverdue = ['meetings', 'overdue-items', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const kSiblingStyle = ['meetings', 'speaking-style', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const kOtherOrgGlossary = ['meetings', 'glossary', SERVER, ORG_B, USER_1] as const;
    const kOtherServerLinks = ['meetings', 'org-minutes-links', OTHER_SERVER, ORG_A, USER_1] as const;

    const seed = () => {
      for (const key of [
        kOverdue,
        kStyle,
        kGlossary,
        kOrgLinks,
        kSiblingOverdue,
        kSiblingStyle,
        kOtherOrgGlossary,
        kOtherServerLinks,
      ]) {
        qc.setQueryData(key, { seeded: true });
      }
    };

    seed();
    evictNotFoundMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(kOverdue)).toBeUndefined();
    expect(qc.getQueryData(kStyle)).toBeUndefined();
    expect(qc.getQueryData(kGlossary)).toBeUndefined();
    expect(qc.getQueryData(kOrgLinks)).toBeUndefined();
    expect(qc.getQueryData(kSiblingOverdue)).toBeDefined();
    expect(qc.getQueryData(kSiblingStyle)).toBeDefined();
    expect(qc.getQueryData(kOtherOrgGlossary)).toBeDefined();
    expect(qc.getQueryData(kOtherServerLinks)).toBeDefined();

    seed();
    await invalidateMeetingQueriesAfterRedaction(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
    });
    expect(qc.getQueryData(kOverdue)).toBeUndefined();
    expect(qc.getQueryData(kStyle)).toBeUndefined();
    expect(qc.getQueryData(kSiblingOverdue)).toBeDefined();
    expect(qc.getQueryData(kOtherOrgGlossary)).toBeDefined();

    seed();
    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: kOverdue,
    });
    expect(qc.getQueryData(kOverdue)).toBeDefined();
    expect(qc.getQueryData(kStyle)).toBeUndefined();
    expect(qc.getQueryData(kGlossary)).toBeUndefined();
    expect(qc.getQueryData(kOrgLinks)).toBeUndefined();
    expect(qc.getQueryData(kSiblingOverdue)).toBeUndefined();
    expect(qc.getQueryData(kSiblingStyle)).toBeUndefined();
    expect(qc.getQueryData(kOtherOrgGlossary)).toBeDefined();
    expect(qc.getQueryData(kOtherServerLinks)).toBeDefined();
  });

  it('enforces source hygiene (zero em dashes, zero kernel-contract mentions in src/**, independent seq refs, Vy-only rule, privacy notice) and VI/EN i18n parity', () => {
    const model3ySrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/slice3y-model.ts'),
      'utf8',
    );
    const reminderSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/OverdueReminderCard.tsx'),
      'utf8',
    );
    const styleSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/SpeakingStyleCard.tsx'),
      'utf8',
    );
    const adminSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingsOrgAdminModal.tsx'),
      'utf8',
    );
    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );
    const listSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingsListScreen.tsx'),
      'utf8',
    );
    const actionsSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/actions.ts'), 'utf8');

    const forbiddenContractRef = ['@ludy', 'kernel-contract'].join('/');
    for (const src of [
      model3ySrc,
      reminderSrc,
      styleSrc,
      adminSrc,
      detailSrc,
      listSrc,
      actionsSrc,
    ]) {
      expect(src).not.toContain(forbiddenContractRef);
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    }

    // Independent action sequence refs & sensitive-read focus guards
    expect(reminderSrc).toContain('wordsSeqRef');
    expect(reminderSrc).toContain('shareSeqRef');
    expect(reminderSrc).toContain('shareActingRef');
    expect(reminderSrc).toContain('observedEpoch');
    expect(reminderSrc).toContain('staleTime: Infinity');
    expect(reminderSrc).toContain('refetchOnWindowFocus: false');
    expect(reminderSrc).not.toMatch(/^\s{2}(?:scopeRef|eligibleRef|accessRevokedRef|localeRef)\.current\s*=/m);
    expect(reminderSrc).toContain('minHeight: 48');
    expect(reminderSrc).toContain('accessibilityState={{ selected, disabled: shareActing }}');
    expect(styleSrc).toContain('staleTime: Infinity');
    expect(styleSrc).toContain('refetchOnWindowFocus: false');
    expect(adminSrc).toContain('glossaryAddSeqRef');
    expect(adminSrc).toContain('glossaryEditSeqRef');
    expect(adminSrc).toContain('glossaryRemoveSeqRef');
    expect(adminSrc).toContain('switchSetSeqRef');
    expect(adminSrc).toContain('revokeLinkSeqRef');
    expect(adminSrc).toContain('refetchOnWindowFocus: false');

    // Exact Vietnamese glossary privacy notice required by issue #9817
    expect(MESSAGES.vi['meetings.admin.glossary.privacyNotice']).toBe(
      'Không ghi tên người, tên khách hàng, số điện thoại hay địa chỉ email vào đây',
    );

    // VI/EN i18n parity for all Slice 3y keys (and zero em/en dashes)
    const slice3yKeys = Object.keys(MESSAGES.vi).filter(
      (k) =>
        k.startsWith('meetings.detail.reminder.') ||
        k.startsWith('meetings.detail.speakingStyle.') ||
        k.startsWith('meetings.admin.'),
    );
    expect(slice3yKeys.length).toBeGreaterThan(100);
    for (const key of slice3yKeys) {
      const viVal = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enVal = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(viVal.trim().length, `vi.${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en.${key}`).toBeGreaterThan(0);
      expect(viVal, `vi.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enVal, `en.${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viVal.match(/\{\w+\}/g)?.sort() ?? [], `placeholders.${key}`).toEqual(
        enVal.match(/\{\w+\}/g)?.sort() ?? [],
      );
    }
  });
});

const ITEM_2 = '00000000-0000-4000-8000-000000000302';

function makeOverdueData(
  items: ReminderOverdueItems['items'] = [
    { itemId: ITEM_1, title: 'Chốt hợp đồng Q1', dueOn: '2026-12-01' },
    { itemId: ITEM_2, title: 'Gửi báo giá khách hàng', dueOn: '2026-12-10' },
  ],
  meetingId = MEETING_1,
): ReminderOverdueItems {
  return { meetingId, items };
}

function makeSharePort(overrides: Partial<SharePort> = {}): SharePort {
  return {
    copyText: vi.fn(async () => true),
    shareText: vi.fn(async () => 'shared' as const),
    ...overrides,
  };
}

function makeCardProps(overrides: Partial<OverdueCardProps> = {}): OverdueCardProps {
  return {
    meetingId: MEETING_1,
    serverUrl: SERVER,
    orgSlug: ORG_A,
    userId: USER_1,
    role: 'member',
    hasPublishedMinutes: true,
    resultsRestricted: false,
    locale: 'vi',
    aiEnabled: true,
    isReadOnly: false,
    hasLiveDetail: true,
    accessRevoked: false,
    sharePort: makeSharePort(),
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
    if (Object.is(cur.type, component)) {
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

function findTextInput(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  return findElementsByType(node, stubComponents.TextInput)[0];
}

function findItemPressables(node: ReactNode): Array<ReactElement<Record<string, unknown>>> {
  return findElementsByType(node, stubComponents.Pressable).filter(
    (el) => el.props['accessibilityRole'] === 'button',
  );
}

function findBodyTexts(node: ReactNode): string[] {
  return findElementsByType(node, stubComponents.Body)
    .map((el) => el.props['children'])
    .filter((child): child is string => typeof child === 'string');
}

function findBannerTextsByTone(node: ReactNode, tone: 'info' | 'warn' | 'danger'): string[] {
  const banners = findElementsByType(node, stubComponents.Banner).filter(
    (el) => el.props['tone'] === tone,
  );
  const texts: string[] = [];
  for (const banner of banners) {
    texts.push(...findBodyTexts(banner));
  }
  return texts;
}

function pressElement(el: ReactElement<Record<string, unknown>> | undefined): void {
  if (!el) throw new Error('Expected interactive element to be present');
  const onPress = el.props['onPress'];
  if (typeof onPress !== 'function') {
    throw new Error('Expected element to have an onPress function');
  }
  (onPress as () => void)();
}

function changeInputText(
  el: ReactElement<Record<string, unknown>> | undefined,
  value: string,
): void {
  if (!el) throw new Error('Expected TextInput element to be present');
  const onChangeText = el.props['onChangeText'];
  if (typeof onChangeText !== 'function') {
    throw new Error('Expected TextInput to have an onChangeText function');
  }
  (onChangeText as (next: string) => void)(value);
}

function createOverdueCardDriver() {
  let latestProps: OverdueCardProps | null = null;
  let latestTree: ReactNode = null;

  function renderOnce(props: OverdueCardProps): ReactNode {
    latestProps = props;
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    const tree = OverdueReminderCard(props);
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

  function render(props: OverdueCardProps): ReactNode {
    let tree = renderOnce(props);
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      tree = renderOnce(props);
    }
    if (safety >= 25) {
      throw new Error('OverdueReminderCard exceeded render convergence limit');
    }
    return tree;
  }

  function flushDirty(): ReactNode {
    if (!latestProps) throw new Error('Cannot flush before initial render');
    let safety = 0;
    while (hookDriver.dirty && safety < 25) {
      safety += 1;
      renderOnce(latestProps);
    }
    return latestTree;
  }

  async function settle(): Promise<ReactNode> {
    for (let round = 0; round < 10; round += 1) {
      for (let tick = 0; tick < 24; tick += 1) {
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

function resetOverdueCardHarness() {
  for (const record of hookDriver.effects) {
    if (record && typeof record.cleanup === 'function') {
      record.cleanup();
    }
  }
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

  queryHarness.registered = null;
  queryHarness.state = {
    data: makeOverdueData(),
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };

  actionsOverride.loadMeetingOverdueItems = null;
  actionsOverride.loadMeetingReminderWords = null;
}

describe('Slice 3y: OverdueReminderCard behavioral hardening (#10188)', () => {
  beforeEach(() => {
    resetOverdueCardHarness();
  });

  afterEach(() => {
    resetOverdueCardHarness();
  });

  it('catches copyText and shareText rejections cleanly with shareUnavailable banner and releases lock', async () => {
    const sharePort = makeSharePort({
      copyText: vi.fn(async () => {
        throw new Error('clipboard denied');
      }),
      shareText: vi.fn(async () => {
        throw new Error('share sheet crashed');
      }),
    });
    const driver = createOverdueCardDriver();
    const props = makeCardProps({ sharePort });

    let tree = driver.render(props);
    pressElement(findItemPressables(tree)[0]);
    tree = driver.flushDirty();

    const copyBtn = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      trVi('meetings.detail.reminder.copyButton'),
    );
    pressElement(copyBtn);
    tree = await driver.settle();
    expect(findBannerTextsByTone(tree, 'danger')).toContain(
      trVi('meetings.detail.reminder.shareUnavailable'),
    );
    // Lock released after failure so Share can still run
    const shareBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      trVi('meetings.detail.reminder.shareButton'),
    );
    expect(shareBtn?.props['disabled']).toBe(false);

    pressElement(shareBtn);
    tree = await driver.settle();
    expect(findBannerTextsByTone(tree, 'danger')).toContain(
      trVi('meetings.detail.reminder.shareUnavailable'),
    );
    expect(
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        trVi('meetings.detail.reminder.copyButton'),
      )?.props['disabled'],
    ).toBe(false);
  });

  it('enforces synchronous double-tap lock, disables items/language chips mid-share, and suppresses stale feedback after edit or unmount', async () => {
    const copyDeferred = createDeferred<boolean>();
    const copyText = vi.fn(() => copyDeferred.promise);
    const sharePort = makeSharePort({ copyText });
    const driver = createOverdueCardDriver();
    const props = makeCardProps({ sharePort });

    let tree = driver.render(props);
    pressElement(findItemPressables(tree)[0]);
    tree = driver.flushDirty();

    const copyBtnBefore = findButtonByLabel(
      tree,
      stubComponents.PrimaryButton,
      trVi('meetings.detail.reminder.copyButton'),
    );
    // Synchronous double-tap before re-render must invoke copyText only once
    pressElement(copyBtnBefore);
    pressElement(copyBtnBefore);
    expect(copyText).toHaveBeenCalledTimes(1);

    tree = driver.flushDirty();
    // Copy, Share, item pressables (preserving minHeight 48 & accessibilityState), and language chips are disabled
    expect(
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        trVi('meetings.detail.reminder.copyButton'),
      )?.props['disabled'],
    ).toBe(true);
    expect(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.shareButton'),
      )?.props['disabled'],
    ).toBe(true);

    const itemPressables = findItemPressables(tree);
    expect(itemPressables[0]?.props['disabled']).toBe(true);
    expect(itemPressables[0]?.props['accessibilityState']).toEqual({
      selected: true,
      disabled: true,
    });
    expect(
      (itemPressables[0]?.props['style'] as Record<string, unknown> | undefined)?.['minHeight'],
    ).toBe(48);
    expect(itemPressables[1]?.props['disabled']).toBe(true);
    expect(itemPressables[1]?.props['accessibilityState']).toEqual({
      selected: false,
      disabled: true,
    });

    const langEnChip = findButtonByLabel(
      tree,
      stubComponents.ChoiceChip,
      trVi('meetings.detail.reminder.langEn'),
    );
    expect(langEnChip?.props['disabled']).toBe(true);

    // Programmatic tap on another item or language chip mid-share is ignored by handler guard
    const draftMidShare = findTextInput(tree)?.props['value'];
    pressElement(itemPressables[1]);
    pressElement(langEnChip);
    tree = driver.flushDirty();
    expect(findTextInput(tree)?.props['value']).toBe(draftMidShare);

    // Editing draftText bumps shareSeqRef, releases shareActing, and suppresses late copy feedback
    changeInputText(findTextInput(tree), 'Nội dung nhắc mới chỉnh sửa');
    tree = driver.flushDirty();
    expect(
      findButtonByLabel(
        tree,
        stubComponents.PrimaryButton,
        trVi('meetings.detail.reminder.copyButton'),
      )?.props['disabled'],
    ).toBe(false);

    copyDeferred.resolve(true);
    tree = await driver.settle();
    expect(findBannerTextsByTone(tree, 'info')).not.toContain(
      trVi('meetings.detail.reminder.copied'),
    );

    // Stale-after-unmount suppression
    const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    const shareText = vi.fn(() => shareDeferred.promise);
    tree = driver.render(makeCardProps({ sharePort: makeSharePort({ shareText }) }));
    const shareBtn = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      trVi('meetings.detail.reminder.shareButton'),
    );
    pressElement(shareBtn);
    expect(shareText).toHaveBeenCalledTimes(1);
    tree = driver.flushDirty();
    expect(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.shareButton'),
      )?.props['disabled'],
    ).toBe(true);
    driver.unmount();
    shareDeferred.resolve('shared');
    await Promise.resolve();
    await Promise.resolve();
    expect(hookDriver.dirty).toBe(false);
  });

  it('wipes sensitive draft state and cancels in-flight Vy/share calls on tenant switch, same-tenant cache epoch bump, and accessRevoked; preserves draft on locale change', async () => {
    const wordsDeferred = createDeferred<{
      ok: true;
      value: { ai: 'used'; words: { greeting: string; closing: string } };
    }>();
    const shareDeferred = createDeferred<'shared' | 'dismissed' | 'unavailable'>();
    actionsOverride.loadMeetingReminderWords = vi.fn(() => wordsDeferred.promise);
    const sharePort = makeSharePort({ shareText: vi.fn(() => shareDeferred.promise) });

    const driver = createOverdueCardDriver();
    let props = makeCardProps({ sharePort, locale: 'vi' });
    let tree = driver.render(props);

    // Locale change while selectedItemId === null updates default reminderLang
    props = makeCardProps({ sharePort, locale: 'en' });
    tree = driver.render(props);
    pressElement(findItemPressables(tree)[0]);
    tree = driver.flushDirty();
    expect(
      findButtonByLabel(
        tree,
        stubComponents.ChoiceChip,
        trVi('meetings.detail.reminder.langEn'),
      )?.props['selected'],
    ).toBe(true);

    // User edits draft, then locale changes back to 'vi' -> draft and selection MUST be preserved
    changeInputText(findTextInput(tree), 'My custom in-progress draft');
    tree = driver.flushDirty();
    props = makeCardProps({ sharePort, locale: 'vi' });
    tree = driver.render(props);
    expect(findTextInput(tree)?.props['value']).toBe('My custom in-progress draft');
    expect(
      findButtonByLabel(
        tree,
        stubComponents.ChoiceChip,
        trVi('meetings.detail.reminder.langEn'),
      )?.props['selected'],
    ).toBe(true);

    // Start Vy wording request, then bump same-tenant cache epoch via session.subscribe
    pressElement(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.vyButton'),
      ),
    );
    tree = driver.flushDirty();
    runtimeHarness.epoch += 1;
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();
    expect(findTextInput(tree)).toBeUndefined();
    expect(findBodyTexts(tree)).toContain(trVi('meetings.detail.reminder.selectHint'));

    // Late Vy resolution from old epoch must not restore draft or notice
    wordsDeferred.resolve({
      ok: true,
      value: { ai: 'used', words: { greeting: 'Xin chào,', closing: 'Cảm ơn.' } },
    });
    tree = await driver.settle();
    expect(findTextInput(tree)).toBeUndefined();
    expect(findBannerTextsByTone(tree, 'info')).not.toContain(
      trVi('meetings.detail.reminder.wording.used'),
    );

    // Select item again, start share, then switch tenant orgSlug in session.subscribe
    pressElement(findItemPressables(tree)[0]);
    tree = driver.flushDirty();
    changeInputText(findTextInput(tree), 'Confidential org-alpha draft');
    tree = driver.flushDirty();
    pressElement(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.shareButton'),
      ),
    );
    tree = driver.flushDirty();

    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_B,
    };
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();
    expect(findTextInput(tree)).toBeUndefined();

    shareDeferred.resolve('shared');
    tree = await driver.settle();
    expect(findBannerTextsByTone(tree, 'info')).not.toContain(
      trVi('meetings.detail.reminder.shared'),
    );

    // Restore org-alpha, select item, then flip accessRevoked -> true -> wipes sensitive state
    runtimeHarness.sessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: ORG_A,
    };
    runtimeHarness.emitSessionChange();
    tree = driver.flushDirty();
    pressElement(findItemPressables(tree)[0]);
    tree = driver.flushDirty();
    changeInputText(findTextInput(tree), 'Revoked meeting draft');
    tree = driver.flushDirty();

    tree = driver.render(makeCardProps({ sharePort, accessRevoked: true }));
    expect(tree).toBeNull();
    // Even if accessRevoked were cleared later, previous sensitive draft was wiped
    tree = driver.render(makeCardProps({ sharePort, accessRevoked: false }));
    expect(findTextInput(tree)).toBeUndefined();
  });

  it('catches unexpected Vy wording throws, surfaces retryAfterSeconds on rate limit, and wipes composer state when selected item disappears on refetch', async () => {
    actionsOverride.loadMeetingReminderWords = vi
      .fn()
      .mockRejectedValueOnce(new Error('unexpected network panic'))
      .mockResolvedValueOnce({ ok: false, reason: 'rate-limited', retryAfterSeconds: 45 });

    const driver = createOverdueCardDriver();
    const props = makeCardProps();
    let tree = driver.render(props);

    pressElement(findItemPressables(tree)[0]);
    tree = driver.flushDirty();

    // 1. Unexpected throw caught cleanly with danger notice and lock released
    pressElement(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.vyButton'),
      ),
    );
    tree = await driver.settle();
    expect(findBannerTextsByTone(tree, 'danger')).toContain(
      trVi(safeMeetingErrorKey('refused')),
    );
    expect(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.vyButton'),
      )?.props['disabled'],
    ).toBe(false);

    // 2. Rate-limited with retryAfterSeconds surfaces exact wait message
    pressElement(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.vyButton'),
      ),
    );
    tree = await driver.settle();
    expect(findBannerTextsByTone(tree, 'danger')).toContain(
      trVi('meetings.detail.error.rateLimitedWait', { seconds: '45' }),
    );

    // 3. Refetch removes selected ITEM_1 -> wipes composer state & cancels in-flight Vy call
    const lateWords = createDeferred<{
      ok: true;
      value: { ai: 'used'; words: { greeting: string; closing: string } };
    }>();
    actionsOverride.loadMeetingReminderWords = vi.fn(() => lateWords.promise);
    pressElement(
      findButtonByLabel(
        tree,
        stubComponents.SecondaryButton,
        trVi('meetings.detail.reminder.vyButton'),
      ),
    );
    tree = driver.flushDirty();

    queryHarness.state = {
      ...queryHarness.state,
      data: makeOverdueData([{ itemId: ITEM_2, title: 'Gửi báo giá khách hàng', dueOn: '2026-12-10' }]),
    };
    tree = driver.render(props);
    expect(findTextInput(tree)).toBeUndefined();
    expect(findBodyTexts(tree)).toContain(trVi('meetings.detail.reminder.selectHint'));

    lateWords.resolve({
      ok: true,
      value: { ai: 'used', words: { greeting: 'Hi', closing: 'Thanks' } },
    });
    tree = await driver.settle();
    expect(findTextInput(tree)).toBeUndefined();
    expect(findBannerTextsByTone(tree, 'info')).not.toContain(
      trVi('meetings.detail.reminder.wording.used'),
    );
  });

  it('suppresses overdueQuery revocation callbacks when unmounted or stale-scope and locks Retry button while isFetching', async () => {
    const onScopeRevoked = vi.fn();
    const onMeetingNotFound = vi.fn();
    const driver = createOverdueCardDriver();

    // 1. Unmounted overdueQuery auth error must NOT fire onScopeRevoked
    const unmountedDeferred = createDeferred<{ ok: false; reason: 'auth' }>();
    actionsOverride.loadMeetingOverdueItems = vi.fn(() => unmountedDeferred.promise);
    driver.render(makeCardProps({ onScopeRevoked, onMeetingNotFound }));
    const queryFn1 = queryHarness.registered?.queryFn;
    expect(queryFn1).toBeTypeOf('function');

    const p1 = queryFn1!({ signal: new AbortController().signal });
    driver.unmount();
    unmountedDeferred.resolve({ ok: false, reason: 'auth' });
    await expect(p1).rejects.toThrow('auth');
    expect(onScopeRevoked).not.toHaveBeenCalled();

    // 2. Stale-scope overdueQuery not-found error must NOT fire onMeetingNotFound
    resetOverdueCardHarness();
    const onScopeRevoked2 = vi.fn();
    const onMeetingNotFound2 = vi.fn();
    const staleScopeDeferred = createDeferred<{ ok: false; reason: 'not-found' }>();
    actionsOverride.loadMeetingOverdueItems = vi.fn(() => staleScopeDeferred.promise);
    const driver2 = createOverdueCardDriver();
    driver2.render(
      makeCardProps({
        meetingId: MEETING_1,
        onScopeRevoked: onScopeRevoked2,
        onMeetingNotFound: onMeetingNotFound2,
      }),
    );
    const queryFn2 = queryHarness.registered?.queryFn;
    const p2 = queryFn2!({ signal: new AbortController().signal });

    // Switch component scope to MEETING_2 before MEETING_1 query finishes
    driver2.render(
      makeCardProps({
        meetingId: MEETING_2,
        onScopeRevoked: onScopeRevoked2,
        onMeetingNotFound: onMeetingNotFound2,
      }),
    );
    staleScopeDeferred.resolve({ ok: false, reason: 'not-found' });
    await expect(p2).rejects.toThrow('not-found');
    expect(onMeetingNotFound2).not.toHaveBeenCalled();
    expect(onScopeRevoked2).not.toHaveBeenCalled();

    // 3. Retry button disabled & blocked while isFetching is true, enabled once idle
    resetOverdueCardHarness();
    const refetch = vi.fn(async () => undefined);
    const rateLimitErr = Object.assign(new Error('rate-limited'), {
      reason: 'rate-limited',
      retryAfterSeconds: 30,
      epoch: 1,
    });
    queryHarness.state = {
      data: undefined,
      isPending: false,
      isFetching: true,
      isError: true,
      error: rateLimitErr,
      refetch,
    };
    const driver3 = createOverdueCardDriver();
    let tree = driver3.render(makeCardProps());
    expect(findBannerTextsByTone(tree, 'danger')).toContain(
      trVi('meetings.detail.error.rateLimitedWait', { seconds: '30' }),
    );
    const retryWhileFetching = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      trVi('meetings.prep.retry'),
    );
    expect(retryWhileFetching?.props['disabled']).toBe(true);
    expect(retryWhileFetching?.props['busy']).toBe(true);
    pressElement(retryWhileFetching);
    expect(refetch).not.toHaveBeenCalled();

    queryHarness.state = {
      ...queryHarness.state,
      isFetching: false,
    };
    tree = driver3.render(makeCardProps());
    const retryWhenIdle = findButtonByLabel(
      tree,
      stubComponents.SecondaryButton,
      trVi('meetings.prep.retry'),
    );
    expect(retryWhenIdle?.props['disabled']).toBe(false);
    pressElement(retryWhenIdle);
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});

describe('Slice 3y: slice3y-model hardening (#10640)', () => {
  it('1. fails closed on cross-meeting ID bleed and invalid expectedMeetingId in sanitizeOverdueItems and sanitizeSpeakingStyle', () => {
    const overduePayload = {
      meetingId: MEETING_2,
      items: [{ itemId: ITEM_1, title: 'Chốt hợp đồng', dueOn: '2026-12-01' }],
    };
    // Foreign meetingId must return null instead of silently accepting foreign meeting data
    expect(sanitizeOverdueItems(overduePayload, MEETING_1)).toBeNull();
    // Invalid expectedMeetingId must return null even when raw.meetingId is a valid UUID
    expect(sanitizeOverdueItems({ meetingId: MEETING_1, items: [] }, 'not-a-uuid')).toBeNull();
    // Malformed non-empty raw.meetingId must fail closed
    expect(sanitizeOverdueItems({ meetingId: 'not-a-uuid', items: [] }, MEETING_1)).toBeNull();
    // Missing raw.meetingId falls back to validated expectedMeetingId
    expect(sanitizeOverdueItems({ items: [] }, ` ${MEETING_1.toUpperCase()} `)).toEqual({
      meetingId: MEETING_1,
      items: [],
    });
    // Matching case-insensitive UUID succeeds
    expect(
      sanitizeOverdueItems(
        { meetingId: ` ${MEETING_1.toUpperCase()} `, items: [] },
        MEETING_1,
      ),
    ).toEqual({ meetingId: MEETING_1, items: [] });

    const stylePayload = {
      meetingId: MEETING_2,
      stage: 'published' as const,
      speakers: [
        {
          speaker: 'Minh An',
          seconds: 60,
          words: 120,
          wordsPerMinute: 120,
          fillerWords: 1,
          fillerShare: 0.01,
          fillerTop: [{ word: 'à', count: 1 }],
          longestStretchSeconds: 20,
        },
      ],
    };
    expect(sanitizeSpeakingStyle(stylePayload, MEETING_1)).toBeNull();
    expect(
      sanitizeSpeakingStyle({ ...stylePayload, meetingId: MEETING_1 }, 'bad-id'),
    ).toBeNull();
    expect(
      sanitizeSpeakingStyle({ ...stylePayload, meetingId: 'bad-id' }, MEETING_1),
    ).toBeNull();
    expect(
      sanitizeSpeakingStyle(
        { stage: 'draft', speakers: [] },
        ` ${MEETING_1.toUpperCase()} `,
      ),
    ).toEqual({
      meetingId: MEETING_1,
      stage: 'draft',
      speakers: [],
    });
  });

  it('2. trims dueOn in formatReminderDay and guards invalid Date and non-finite days in computeDaysOverdue and reminderLateOf', () => {
    expect(formatReminderDay('  2026-12-31  ')).toBe('31/12/2026');
    expect(formatReminderDay('0050-01-01')).toBeNull();
    expect(formatReminderDay('2026-02-29')).toBeNull();

    const validNow = new Date('2026-12-18T12:00:00+07:00');
    expect(computeDaysOverdue('  2026-12-16  ', validNow)).toBe(2);
    expect(computeDaysOverdue('2026-12-16', new Date('invalid'))).toBe(0);
    expect(Number.isNaN(computeDaysOverdue('2026-12-16', new Date('invalid')))).toBe(false);

    expect(reminderLateOf(Number.NaN)).toBe('days');
    expect(reminderLateOf(Number.POSITIVE_INFINITY)).toBe('days');
    expect(reminderLateOf(Number.NEGATIVE_INFINITY)).toBe('days');
    expect(reminderLateOf(-5)).toBe('days');
    expect(reminderLateOf(3)).toBe('days');
    expect(reminderLateOf(4)).toBe('week');
    expect(reminderLateOf(11)).toBe('weeks');
  });

  it('3. guards non-finite/non-positive max and measures Unicode code points for astral emoji in buildMeetingReminderDraft', () => {
    const labels = {
      greeting: 'Chào anh/chị,',
      line: (title: string, due: string) => `Nhắc: ${title} (${due})`,
      closing: '',
    };

    // Astral emoji counts as 1 code point (not 2 UTF-16 code units) and never splits surrogate pairs
    const emojiTitle = '🚀'.repeat(10);
    const expectedText = `Chào anh/chị,\n\nNhắc: ${emojiTitle} (10/12/2026)`;
    const expectedCodePoints = Array.from(expectedText).length;
    expect(expectedText.length).toBe(expectedCodePoints + 10);

    const exactFit = buildMeetingReminderDraft({
      title: emojiTitle,
      dueOn: '2026-12-10',
      labels,
      max: expectedCodePoints,
    });
    expect(exactFit.ok).toBe(true);
    expect(exactFit.length).toBe(expectedCodePoints);
    expect(exactFit.fits).toBe(true);
    expect(exactFit.text).toBe(expectedText);

    const oneShort = buildMeetingReminderDraft({
      title: emojiTitle,
      dueOn: '2026-12-10',
      labels,
      max: expectedCodePoints - 1,
    });
    expect(oneShort.ok).toBe(true);
    expect(oneShort.length).toBe(expectedCodePoints);
    expect(oneShort.fits).toBe(false);
    expect(oneShort.text).toBe(expectedText);

    // Non-finite or non-positive max falls back to REMINDER_MAX_CHARS
    for (const badMax of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const shortDraft = buildMeetingReminderDraft({
        title: 'Gửi hợp đồng',
        dueOn: '2026-12-10',
        labels,
        max: badMax,
      });
      expect(shortDraft.ok).toBe(true);
      expect(shortDraft.fits).toBe(true);

      const hugeDraft = buildMeetingReminderDraft({
        title: 'A'.repeat(REMINDER_MAX_CHARS),
        dueOn: '2026-12-10',
        labels,
        max: badMax,
      });
      expect(hugeDraft.ok).toBe(true);
      expect(hugeDraft.fits).toBe(false);
    }
  });

  it('4. keeps sortSpeakingStyleSpeakers transitive with vi collation and original-index tie-break, and prevents NaN talkShare', () => {
    const makeSpeaker = (overrides: Partial<SpeakerStyle>): SpeakerStyle => ({
      speaker: 'Minh An',
      seconds: 60,
      words: 100,
      wordsPerMinute: 100,
      fillerWords: 2,
      fillerShare: 0.02,
      fillerTop: [],
      longestStretchSeconds: 20,
      ...overrides,
    });

    const corruptSpeakers: SpeakerStyle[] = [
      makeSpeaker({
        speaker: 'Đức',
        seconds: Number.NaN,
        wordsPerMinute: Number.NaN,
        fillerShare: Number.NaN,
        fillerWords: Number.NaN,
        longestStretchSeconds: Number.NaN,
      }),
      makeSpeaker({
        speaker: 'An',
        seconds: Number.POSITIVE_INFINITY,
        wordsPerMinute: Number.POSITIVE_INFINITY,
        fillerShare: Number.POSITIVE_INFINITY,
        fillerWords: Number.POSITIVE_INFINITY,
        longestStretchSeconds: Number.POSITIVE_INFINITY,
      }),
      makeSpeaker({
        speaker: 'Bình',
        seconds: 120,
        wordsPerMinute: 140,
        fillerShare: 0.05,
        fillerWords: 5,
        longestStretchSeconds: 45,
      }),
      makeSpeaker({
        speaker: 'Chi',
        seconds: 40,
        wordsPerMinute: 110,
        fillerShare: 0.1,
        fillerWords: 4,
        longestStretchSeconds: 30,
      }),
    ];

    // Valid finite speakers always sort ahead of NaN/Infinity speakers across every sort mode
    expect(sortSpeakingStyleSpeakers(corruptSpeakers, 'talkTime').map((s) => s.speaker)).toEqual([
      'Bình',
      'Chi',
      'An',
      'Đức',
    ]);
    expect(sortSpeakingStyleSpeakers(corruptSpeakers, 'wpm').map((s) => s.speaker)).toEqual([
      'Bình',
      'Chi',
      'An',
      'Đức',
    ]);
    expect(sortSpeakingStyleSpeakers(corruptSpeakers, 'fillers').map((s) => s.speaker)).toEqual([
      'Chi',
      'Bình',
      'An',
      'Đức',
    ]);
    expect(sortSpeakingStyleSpeakers(corruptSpeakers, 'stretch').map((s) => s.speaker)).toEqual([
      'Bình',
      'Chi',
      'An',
      'Đức',
    ]);

    // Vietnamese locale ordering ('Dũng' < 'Đức' < 'Em') plus deterministic original-index tie-breaker
    const tied: SpeakerStyle[] = [
      makeSpeaker({ speaker: 'Em', seconds: 50, words: 1 }),
      makeSpeaker({ speaker: 'Đức', seconds: 50, words: 2 }),
      makeSpeaker({ speaker: 'Dũng', seconds: 50, words: 3 }),
      makeSpeaker({ speaker: 'Đức', seconds: 50, words: 4 }),
    ];
    const sortedTied = sortSpeakingStyleSpeakers(tied, 'talkTime');
    expect(sortedTied.map((s) => `${s.speaker}:${s.words}`)).toEqual([
      'Dũng:3',
      'Đức:2',
      'Đức:4',
      'Em:1',
    ]);

    // attachSpeakerTalkShares ignores NaN, Infinity, negative, and sum-overflow without ever returning NaN
    const shares = attachSpeakerTalkShares([
      makeSpeaker({ speaker: 'NaN', seconds: Number.NaN }),
      makeSpeaker({ speaker: 'Inf', seconds: Number.POSITIVE_INFINITY }),
      makeSpeaker({ speaker: 'Neg', seconds: -20 }),
      makeSpeaker({ speaker: 'ValidA', seconds: 75 }),
      makeSpeaker({ speaker: 'ValidB', seconds: 25 }),
    ]);
    expect(shares.map((s) => s.talkShare)).toEqual([0, 0, 0, 0.75, 0.25]);
    for (const item of shares) {
      expect(Number.isFinite(item.talkShare)).toBe(true);
    }

    const overflowShares = attachSpeakerTalkShares([
      makeSpeaker({ speaker: 'Big1', seconds: Number.MAX_VALUE }),
      makeSpeaker({ speaker: 'Big2', seconds: Number.MAX_VALUE }),
    ]);
    expect(overflowShares.map((s) => s.talkShare)).toEqual([0, 0]);
  });

  it('5. sanitizes direct SpeakingStyle objects and guards non-finite/negative metrics in formatSpeakingStylePlainText', () => {
    const dirtyStyle: SpeakingStyle = {
      meetingId: MEETING_1,
      stage: 'published',
      speakers: [
        {
          speaker: `Minh\u202E An\nline2 ${MEETING_1}\uD800`,
          seconds: Number.NaN,
          words: 100,
          wordsPerMinute: Number.NaN,
          fillerWords: -7,
          fillerShare: Number.POSITIVE_INFINITY,
          fillerTop: [
            { word: `ờm\u202E\n${ITEM_1}\uD800`, count: 3 },
            { word: MEETING_1, count: 4 },
            { word: 'à', count: Number.NaN },
            { word: 'ừm', count: Number.POSITIVE_INFINITY },
            { word: 'thì', count: -2 },
            { word: 'là', count: 0 },
          ],
          longestStretchSeconds: Number.POSITIVE_INFINITY,
        },
        {
          speaker: MEETING_2,
          seconds: 30,
          words: 60,
          wordsPerMinute: -15,
          fillerWords: Number.POSITIVE_INFINITY,
          fillerShare: Number.NaN,
          fillerTop: [{ word: 'à', count: Number.NaN }],
          longestStretchSeconds: -5,
        },
      ],
    };

    const textVi = formatSpeakingStylePlainText({
      meetingTitle: `Họp\u202E\n${MEETING_1}\uD800`,
      style: dirtyStyle,
      locale: 'vi',
    });
    expect(textVi).not.toBeNull();
    expect(textVi!).not.toMatch(UUID_RE);
    expect(textVi!).not.toContain('\u202E');
    expect(textVi!).not.toContain('\uD800');
    expect(textVi!).not.toContain('NaN');
    expect(textVi!).not.toContain('Infinity');
    expect(textVi!).not.toContain('-7');
    expect(textVi!).not.toContain('-15');
    expect(textVi!).not.toContain('[]');
    expect(textVi!).toContain('Họp (Đã xuất bản)');
    expect(textVi!).toContain('- Minh An line2:');
    expect(textVi!).toContain('[ờm x3]');
    expect(textVi!).toContain('- Người nói:');
    expect(textVi!).toContain('chưa đủ thời lượng');
    expect(textVi!).toContain('0 từ đệm');

    const textEn = formatSpeakingStylePlainText({
      meetingTitle: 'Sync',
      style: dirtyStyle,
      locale: 'en',
    });
    expect(textEn).not.toBeNull();
    expect(textEn!).toContain('- Speaker:');
    expect(textEn!).toContain('not enough talk time');
    expect(textEn!).toContain('0 fillers');
  });

  it('6. enforces NFKC digit cap, NFD dedupe/filter, strict ISO timestamps, and UUID stripping on createdByName', () => {
    // NFKC compatibility/superscript/circled digits cannot bypass the 4-digit cap
    expect(glossaryTermProblem('MST ¹²³⁴⁵')).toBe('too-many-digits');
    expect(glossaryTermProblem('SKU ①②③④⑤')).toBe('too-many-digits');
    expect(glossaryTermProblem('Order ０１２３４')).toBe('too-many-digits');
    expect(glossaryTermProblem('MST ¹²³⁴')).toBeNull();

    // NFD Vietnamese terms match NFC duplicate detection and filter queries, and excludeTermId is trimmed
    const nfdTerm = 'Họp quý'.normalize('NFD');
    const nfdSearchTerm = 'Báo giá'.normalize('NFD');
    const existing = [
      {
        id: TERM_1,
        term: nfdTerm,
        createdAt: '2026-12-18T05:00:00.000Z',
        updatedAt: '2026-12-18T05:00:00.000Z',
      },
      {
        id: TERM_2,
        term: nfdSearchTerm,
        createdAt: '2026-12-18T05:01:00.000Z',
        updatedAt: '2026-12-18T05:01:00.000Z',
      },
    ];
    expect(validateGlossaryTermInput('Họp quý', existing)).toEqual({
      ok: false,
      problem: 'duplicate',
    });
    expect(validateGlossaryTermInput('Họp quý', existing, `  ${TERM_1.toUpperCase()}  `)).toEqual({
      ok: true,
      term: 'Họp quý',
    });
    expect(filterGlossaryTerms(existing, 'báo')).toHaveLength(1);
    expect(filterGlossaryTerms(existing, 'họp'.normalize('NFD'))).toHaveLength(1);

    // sanitizeGlossaryTerms rejects non-ISO and impossible Gregorian timestamps
    const sanitizedGlossary = sanitizeGlossaryTerms({
      terms: [
        {
          id: TERM_1,
          term: 'Valid Leap Day',
          createdAt: '2024-02-29T05:00:00.123456Z',
          updatedAt: '2026-12-18T12:00:00+07:00',
        },
        {
          id: '00000000-0000-4000-8000-000000000407',
          term: 'Lowercase TZ',
          createdAt: '2026-12-18t05:00:00z',
          updatedAt: '2026-12-18T05:00:00.000Z',
        },
        {
          id: TERM_2,
          term: 'Non-leap Feb 29',
          createdAt: '2026-02-29T05:00:00.000Z',
          updatedAt: '2026-12-18T05:00:00.000Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000403',
          term: 'April 31',
          createdAt: '2026-04-31T05:00:00.000Z',
          updatedAt: '2026-12-18T05:00:00.000Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000404',
          term: 'Date Only',
          createdAt: '2026-12-18',
          updatedAt: '2026-12-18T05:00:00.000Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000405',
          term: 'Missing Offset',
          createdAt: '2026-12-18T05:00:00',
          updatedAt: '2026-12-18T05:00:00.000Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000406',
          term: 'Bad UpdatedAt',
          createdAt: '2026-12-18T05:00:00.000Z',
          updatedAt: 'not-a-timestamp',
        },
      ],
    });
    expect(sanitizedGlossary?.terms).toEqual([
      {
        id: TERM_1,
        term: 'Valid Leap Day',
        createdAt: '2024-02-29T05:00:00.123456Z',
        updatedAt: '2026-12-18T12:00:00+07:00',
      },
    ]);

    // sanitizeOrgMinutesLinks validates timestamps, nulls invalid firstViewedAt, and strips raw UUIDs from createdByName
    const sanitizedLinks = sanitizeOrgMinutesLinks({
      items: [
        {
          id: LINK_1,
          meetingId: MEETING_1,
          meetingTitle: 'Họp quý',
          canOpenMeeting: true,
          createdByName: `Minh An ${USER_1}`,
          createdAt: '2026-12-18T05:00:00.000Z',
          expiresAt: '2027-01-17T05:00:00.000Z',
          views: 2,
          firstViewedAt: '2026-02-29T06:00:00.000Z',
        },
        {
          id: LINK_2,
          meetingId: MEETING_2,
          meetingTitle: 'Họp ẩn',
          canOpenMeeting: false,
          createdByName: USER_1,
          createdAt: '2026-12-18T05:05:00+07:00',
          expiresAt: '2027-01-17T05:05:00+07:00',
          views: 5,
          firstViewedAt: '2026-12-18T06:05:00.000Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000503',
          meetingId: MEETING_1,
          meetingTitle: 'Bad CreatedAt',
          canOpenMeeting: true,
          createdByName: 'Lan Chi',
          createdAt: '2026-02-30T05:00:00.000Z',
          expiresAt: '2027-01-17T05:00:00.000Z',
          views: 1,
          firstViewedAt: null,
        },
        {
          id: '00000000-0000-4000-8000-000000000504',
          meetingId: MEETING_1,
          meetingTitle: 'Bad ExpiresAt',
          canOpenMeeting: true,
          createdByName: 'Lan Chi',
          createdAt: '2026-12-18T05:00:00.000Z',
          expiresAt: '2026-12-18T25:00:00.000Z',
          views: 1,
          firstViewedAt: null,
        },
      ],
    });
    expect(sanitizedLinks?.items).toEqual([
      {
        id: LINK_1,
        meetingId: MEETING_1,
        meetingTitle: 'Họp quý',
        canOpenMeeting: true,
        createdByName: 'Minh An',
        createdAt: '2026-12-18T05:00:00.000Z',
        expiresAt: '2027-01-17T05:00:00.000Z',
        views: 2,
        firstViewedAt: null,
      },
      {
        id: LINK_2,
        meetingId: MEETING_2,
        meetingTitle: null,
        canOpenMeeting: false,
        createdByName: null,
        createdAt: '2026-12-18T05:05:00+07:00',
        expiresAt: '2027-01-17T05:05:00+07:00',
        views: null,
        firstViewedAt: null,
      },
    ]);
  });
});
