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
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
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
} from '../src/screens/meetings/slice3y-model.ts';
import { SERVER } from './helpers.ts';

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
    expect(reminderSrc).toContain('staleTime: Infinity');
    expect(reminderSrc).toContain('refetchOnWindowFocus: false');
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
