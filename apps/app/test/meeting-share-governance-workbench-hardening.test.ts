// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11368 hardening of meeting-share-governance-workbench pure helpers:
// NFC + invisible format/filler/tag sanitization, embedded hex-adjacent & parenthesized UUID scrubbing,
// strict ISO-8601 firstViewedAt/repliedAt classification, invisible-only draft completeness & duplicate
// segment key deduplication, defensive runtime guards (null/non-array/corrupt entries/throwing getters),
// safe integer bounds in computeZaloBudget, and NFC-deduplicated/sanitized selectAllZaloKeys.
import { describe, expect, it } from 'vitest';
import {
  MEETING_ZALO_DRAFT_MAX,
  type FollowupReplies,
  type FollowupReplyCheckAnswer,
  type MinutesLinkItem,
  type MinutesVersion,
  type OrgMinutesLinkItem,
  type TranslationSegment,
} from '@ludy/kernel-contract';
import {
  LINK_EXPIRING_SOON_MS,
  computeZaloBudget,
  countFollowupRecipients,
  countFollowupVyItems,
  countMinutesLinks,
  filterFollowupRecipients,
  filterFollowupVyItems,
  filterMinutesLinks,
  filterOrgMinutesLinks,
  filterVersionSegments,
  formatFollowupAwaitingCopy,
  formatFollowupVyStatusCopy,
  formatMinutesLinkInviteMessage,
  formatPublishedMinutesVersionCopy,
  formatZaloCopyFallback,
  normalizeZaloKey,
  sanitizeShareCopyText,
  selectAllZaloKeys,
  summarizeVersionSegments,
  type FollowupVyItemFilter,
} from '../src/lib/meeting-share-governance-workbench.ts';

const UUID_1 = '550e8400-e29b-41d4-a716-446655440000';
const UUID_2 = '99999999-8888-4777-8666-555555555555';
const ITEM_1 = '10000000-0000-4000-8000-000000001136';
const LINK_1 = '30000000-0000-4000-8000-000000001131';
const LINK_2 = '30000000-0000-4000-8000-000000001132';
const LINK_3 = '30000000-0000-4000-8000-000000001133';
const LINK_4 = '30000000-0000-4000-8000-000000001134';
const MEETING_1 = '00000000-0000-4000-8000-000000001136';
const TOKEN = 'Zq9-_'.repeat(8) + 'Zq9';
const NOW = Date.parse('2026-12-21T00:00:00.000Z');

const EXTRA_INVISIBLE_CHARS = [
  '\u034F', // Combining Grapheme Joiner
  '\u115F', // Hangul Choseong Filler
  '\u1160', // Hangul Jungseong Filler
  '\u180E', // Mongolian Vowel Separator
  '\u2061', // Function Application
  '\u2062', // Invisible Times
  '\u2063', // Invisible Separator
  '\u2064', // Invisible Plus
  '\u2800', // Braille Pattern Blank
  '\u3164', // Hangul Filler
  '\uFFA0', // Halfwidth Hangul Filler
  '\uFFF9', // Interlinear Annotation Anchor
  '\uFFFA', // Interlinear Annotation Separator
  '\uFFFB', // Interlinear Annotation Terminator
  '\u{E0000}', // Tag range start
  '\u{E0001}', // Language Tag
  '\u{E0041}', // Tag Latin Capital Letter A
  '\u{E007F}', // Cancel Tag
] as const;

describe('meeting-share-governance-workbench hardening (#11368)', () => {
  describe('1. NFC normalization and invisible format/filler/tag stripping', () => {
    it('normalizes Vietnamese NFD text to NFC and strips all invisible/filler/tag chars while keeping newlines and indentation', () => {
      const nfdLine1 = 'Ho\u0323p\u034F giao\u115F ban\u1160 tua\u0302\u0300n\u180E';
      const nfdLine2 = '  Gu\u031B\u0309i\u2061\u2062\u2063\u2064 ba\u0301o\u2800 gia\u0301\u3164\uFFA0\uFFF9\uFFFA\uFFFB\u{E0001}\u{E007F}';
      const cleaned = sanitizeShareCopyText(`${nfdLine1}\r\n${nfdLine2}`);
      expect(cleaned).toBe('Họp giao ban tuần\n  Gửi báo giá');
      expect(cleaned).toBe(cleaned.normalize('NFC'));
      for (const ch of EXTRA_INVISIBLE_CHARS) {
        expect(cleaned).not.toContain(ch);
      }

      // A string consisting solely of invisible filler/tag/bidi/control characters collapses to empty.
      expect(sanitizeShareCopyText(EXTRA_INVISIBLE_CHARS.join(''))).toBe('');
      expect(sanitizeShareCopyText(`\u2800\n\u3164\r\n  \u{E0001}\u034F  `)).toBe('');
      expect(formatZaloCopyFallback(`${nfdLine1}\n\n  ${nfdLine2.trim()}`)).toBe('Họp giao ban tuần\n\n  Gửi báo giá');
    });

    it('applies NFC and invisible stripping across inline formatters and invite URL validation', () => {
      const url = `https://app.example.test/-/minutes#${TOKEN}`;
      const invite = formatMinutesLinkInviteMessage({
        url: `\u{E0001}\u034F${url}\u2800\u3164`,
        labels: {
          intro: 'Bie\u0302n ba\u0309n\u2800 ho\u0323p\u{E007F}:',
          expiresLine: 'He\u0302\u0301t ha\u0323n\u3164 2099-01-15',
        },
      });
      expect(invite).toBe(`Biên bản họp:\n${url}\nHết hạn 2099-01-15`);
      expect(invite).toBe(invite.normalize('NFC'));

      // Tag/invisible chars inserted inside a forbidden protocol are stripped before protocol checks.
      expect(
        formatMinutesLinkInviteMessage({
          url: 'java\u034F\u{E0001}script:alert(1)',
          labels: { intro: 'Hi', expiresLine: 'Soon' },
        }),
      ).toBe('');

      // Diacritic-insensitive org link search ignores invisible fillers in query and titles.
      const orgLinks: OrgMinutesLinkItem[] = [
        {
          id: LINK_1,
          meetingId: MEETING_1,
          meetingTitle: 'Ho\u0323p\u2800 giao\u3164 ban',
          canOpenMeeting: true,
          createdByName: 'Chi\u0323\u034F Lan',
          createdAt: '2026-12-10T00:00:00.000Z',
          expiresAt: new Date(NOW + 10 * 3600 * 1000).toISOString(),
          views: 1,
          firstViewedAt: '2026-12-11T00:00:00.000Z',
        },
      ];
      expect(filterOrgMinutesLinks(orgLinks, 'all', '\u2800\u3164\u{E0001}', NOW)).toHaveLength(1);
      expect(filterOrgMinutesLinks(orgLinks, 'all', 'giao\u2800 ban', NOW)).toHaveLength(1);
    });
  });

  describe('2. Embedded hex-adjacent and parenthesized UUID scrubbing', () => {
    it('scrubs hex-adjacent embedded UUIDs and parenthesized UUIDs without leaving empty parens in multiline copy', () => {
      const multiline = [
        `Ticket id${UUID_1} and ref${UUID_2} ready`,
        `  Customer (${UUID_1}) confirmed ( ${UUID_2.toUpperCase()} )`,
        `  Nested ((${UUID_1})) note`,
        `  Multi-nested ((${UUID_1}), (${UUID_2})) clean`,
        `  Interleaved 550e8400-e29b-41d4-a716-${UUID_2}446655440000 scrubbed`,
        `  Split paren (550e8400(${UUID_2})-e29b-41d4-a716-446655440000) scrubbed`,
        `  Keep literal () intact while removing (${UUID_1})`,
        `  Split (550e8400\u034F-e29b\u2800-41d4-a716-446655440000) gone`,
        `  (${UUID_1})`,
      ].join('\n');

      const cleaned = sanitizeShareCopyText(multiline);
      expect(cleaned).toBe(
        [
          'Ticket id and ref ready',
          '  Customer confirmed',
          '  Nested note',
          '  Multi-nested clean',
          '  Interleaved scrubbed',
          '  Split paren scrubbed',
          '  Keep literal () intact while removing',
          '  Split gone',
        ].join('\n'),
      );
      expect(cleaned).not.toContain('550e8400');
      expect(cleaned).not.toContain('99999999');

      // Deeply nested parentheses around a UUID collapse linearly without O(n^2) slowdown.
      const deepNested = `Prefix ${'('.repeat(2000)}${UUID_1}${')'.repeat(2000)} suffix`;
      expect(sanitizeShareCopyText(deepNested)).toBe('Prefix suffix');
    });

    it('scrubs embedded hex-adjacent and parenthesized UUIDs across all inline copy formatters', () => {
      const invite = formatMinutesLinkInviteMessage({
        url: `https://app.example.test/-/minutes#${TOKEN}`,
        labels: {
          intro: `Minutes ref${UUID_1} (${UUID_2})`,
          expiresLine: `Valid for id550e8400-e29b-41d4-a716-${UUID_2}446655440000`,
        },
      });
      expect(invite).toBe(`Minutes ref\nhttps://app.example.test/-/minutes#${TOKEN}\nValid for id`);
      expect(invite).not.toContain('()');
      expect(invite).not.toContain('550e8400');
      expect(invite).not.toContain('99999999');

      const publishedCopy = formatPublishedMinutesVersionCopy(
        {
          segments: [
            { key: 'summary', text: `Summary id${UUID_1} (${UUID_2})` },
            { key: 'decision:0', text: `Approve ref${UUID_1} (${UUID_2})` },
            { key: `item:${ITEM_1}`, text: `Send contract (${UUID_1}) id${UUID_2}` },
          ],
        },
        { decisions: ['D0'], items: [{ id: ITEM_1, title: 'T1' }] },
        { heading: `Heading (${UUID_1})`, decisions: 'Decisions:', items: 'Items:', note: `Note ref${UUID_2}` },
      );
      expect(publishedCopy).toContain('Heading');
      expect(publishedCopy).toContain('Summary id');
      expect(publishedCopy).toContain('- Approve ref');
      expect(publishedCopy).toContain('- Send contract id');
      expect(publishedCopy).toContain('Note ref');
      expect(publishedCopy).not.toContain('()');
      expect(publishedCopy).not.toContain('550e8400');
      expect(publishedCopy).not.toContain('99999999');

      const vyCopy = formatFollowupVyStatusCopy(
        [
          {
            itemId: ITEM_1,
            title: `Ship order id${UUID_1} (${UUID_2})`,
            status: 'confirmed',
            quote: `OK ref${UUID_1} (${UUID_2})`,
            address: `lan@example.test (${UUID_1})`,
            conversationId: UUID_2,
            repliedAt: '2026-12-20T09:00:00Z',
          },
        ],
        {
          heading: 'Check',
          draftLabel: 'Draft',
          statusLabels: { confirmed: 'OK', disputed: 'Disputed', no_word: 'No word' },
        },
      );
      expect(vyCopy).toContain('- [OK] Ship order id');
      expect(vyCopy).toContain('"OK ref" (lan@example.test)');
      expect(vyCopy).not.toContain('()');
      expect(vyCopy).not.toContain('550e8400');
      expect(vyCopy).not.toContain('99999999');

      // UUID-only segment produces empty output rather than headings only.
      expect(
        formatPublishedMinutesVersionCopy(
          { segments: [{ key: 'summary', text: `(${UUID_1})` }] },
          { decisions: [], items: [] },
          { heading: 'Heading', decisions: 'D', items: 'I', note: 'N' },
        ),
      ).toBe('');
    });
  });

  describe('3. Strict ISO-8601 validation for firstViewedAt and repliedAt', () => {
    it('fails closed to never_viewed when views === 0 and firstViewedAt is invisible or corrupt', () => {
      const future = new Date(NOW + LINK_EXPIRING_SOON_MS + 60_000).toISOString();
      const items: MinutesLinkItem[] = [
        { id: LINK_1, state: 'live', createdAt: '2026-12-01T00:00:00Z', expiresAt: future, revokedAt: null, views: 0, firstViewedAt: '\u200B\u2800' },
        { id: LINK_2, state: 'live', createdAt: '2026-12-01T00:00:00Z', expiresAt: future, revokedAt: null, views: 0, firstViewedAt: 'not-a-timestamp' },
        { id: LINK_3, state: 'live', createdAt: '2026-12-01T00:00:00Z', expiresAt: future, revokedAt: null, views: 0, firstViewedAt: '2026-02-30T00:00:00Z' },
        { id: LINK_4, state: 'live', createdAt: '2026-12-01T00:00:00Z', expiresAt: future, revokedAt: null, views: 0, firstViewedAt: '2026-12-10T09:00:00+07:00' },
      ];
      expect(countMinutesLinks(items, NOW)).toEqual({
        all: 4,
        live: 4,
        viewed: 1,
        never_viewed: 3,
        expiring_soon: 0,
        ended: 0,
      });
      expect(filterMinutesLinks(items, 'viewed', NOW).map((i) => i.id)).toEqual([LINK_4]);
      expect(filterMinutesLinks(items, 'never_viewed', NOW).map((i) => i.id)).toEqual([LINK_1, LINK_2, LINK_3]);
    });

    it('fails closed to awaiting when repliedAt is invisible, date-only, rollover, or timezone-less', () => {
      const recipients: FollowupReplies['recipients'] = [
        { address: 'valid@example.test', repliedAt: '2026-12-20T09:30:00+07:00', conversationId: UUID_1 },
        { address: 'invisible@example.test', repliedAt: '\u200B\u2800\u3164', conversationId: null },
        { address: 'corrupt@example.test', repliedAt: 'replied yesterday', conversationId: null },
        { address: 'rollover@example.test', repliedAt: '2026-02-29T10:00:00Z', conversationId: null },
        { address: 'dateonly@example.test', repliedAt: '2026-12-20', conversationId: null },
        { address: 'notz@example.test', repliedAt: '2026-12-20T09:30:00', conversationId: null },
      ];
      expect(countFollowupRecipients(recipients)).toEqual({ all: 6, replied: 1, awaiting: 5 });
      expect(filterFollowupRecipients(recipients, 'replied').map((r) => r.address)).toEqual(['valid@example.test']);
      expect(filterFollowupRecipients(recipients, 'awaiting')).toHaveLength(5);

      const awaitingCopy = formatFollowupAwaitingCopy(recipients, { heading: 'Awaiting:', status: 'No reply' });
      expect(awaitingCopy).toContain('invisible@example.test');
      expect(awaitingCopy).toContain('corrupt@example.test');
      expect(awaitingCopy).toContain('rollover@example.test');
      expect(awaitingCopy).not.toContain('valid@example.test');
    });
  });

  describe('4. Invisible-only bilingual segment drafts and duplicate segment key deduplication', () => {
    it('treats invisible/control-only segment drafts as missing and deduplicates duplicate segment keys', () => {
      const segments = [
        { key: 'summary', text: 'Tóm tắt 1' },
        { key: 'summary', text: 'Tóm tắt trùng lặp' },
        { key: 'decision:0', text: 'Quyết định 0' },
        { key: 'decision:1', text: 'Quyết định 1' },
        { key: `item:${ITEM_1}`, text: 'Việc 1' },
        { key: `item:${ITEM_1}\u200B`, text: 'Việc 1 trùng invisible' },
        { key: '   ', text: 'Blank key ignored' },
        { key: '\u2800\u3164', text: 'Invisible key ignored' },
      ];
      const draft: Record<string, string> = {
        summary: 'Agreed summary',
        'decision:0': '\u200B\u2800\u3164\u0007\u202E\u{E0001}  ',
        'decision:1': '\u034F\u115F\u1160\u180E\u2061\uFFA0\uFFF9',
        [`item:${ITEM_1}`]: 'Send contract',
      };
      const translated: Pick<TranslationSegment, 'key' | 'state' | 'codes'>[] = [
        { key: 'summary', state: 'warn', codes: ['NAME_ADDED'] },
        { key: 'decision:0', state: 'refused', codes: ['UNCHANGED'] },
        { key: 'decision:1', state: 'ok', codes: [] },
      ];

      expect(summarizeVersionSegments(segments, draft, translated)).toEqual({
        total: 4,
        filled: 2,
        missing: 2,
        refused: 1,
        flagged: 1,
        needsReview: 2,
      });

      const allFiltered = filterVersionSegments(segments, 'all', draft, translated);
      expect(allFiltered.map((s) => s.key)).toEqual(['summary', 'decision:0', 'decision:1', `item:${ITEM_1}`]);
      expect(allFiltered[0]?.text).toBe('Tóm tắt 1');

      expect(filterVersionSegments(segments, 'missing', draft, translated).map((s) => s.key)).toEqual([
        'decision:0',
        'decision:1',
      ]);
      expect(filterVersionSegments(segments, 'needs_review', draft, translated).map((s) => s.key)).toEqual([
        'summary',
        'decision:0',
      ]);
    });
  });

  describe('5. Defensive runtime guards, throwing getters, computeZaloBudget bounds, and selectAllZaloKeys', () => {
    it('never throws on null/non-array inputs, corrupt entries, missing objects, or throwing getters across all helpers', () => {
      const boomGetter = () => {
        throw new Error('getter explosion');
      };

      const throwingLink = Object.defineProperties(
        {},
        {
          state: { enumerable: true, get: boomGetter },
          expiresAt: { enumerable: true, get: boomGetter },
          views: { enumerable: true, get: boomGetter },
          firstViewedAt: { enumerable: true, get: boomGetter },
          canOpenMeeting: { enumerable: true, get: boomGetter },
          meetingTitle: { enumerable: true, get: boomGetter },
          createdByName: { enumerable: true, get: boomGetter },
        },
      ) as OrgMinutesLinkItem;

      const validLink: OrgMinutesLinkItem = {
        id: LINK_1,
        meetingId: MEETING_1,
        meetingTitle: 'Valid meeting',
        canOpenMeeting: true,
        createdByName: 'Lan',
        createdAt: '2026-12-01T00:00:00Z',
        expiresAt: new Date(NOW + 24 * 3600 * 1000).toISOString(),
        views: 2,
        firstViewedAt: '2026-12-02T00:00:00Z',
      };

      expect(countMinutesLinks(null as unknown as MinutesLinkItem[], NOW)).toEqual({
        all: 0,
        live: 0,
        viewed: 0,
        never_viewed: 0,
        expiring_soon: 0,
        ended: 0,
      });
      expect(filterMinutesLinks('bad' as unknown as MinutesLinkItem[], 'all', NOW)).toEqual([]);
      expect(filterOrgMinutesLinks(undefined as unknown as OrgMinutesLinkItem[], 'live', 'lan', NOW)).toEqual([]);

      // `all` counts only valid object entries; throwing getters fail closed as ended with unreadable views.
      const mixedLinks = [null, undefined, 42, 'bad', [], validLink, throwingLink] as unknown as OrgMinutesLinkItem[];
      expect(countMinutesLinks(mixedLinks, NOW)).toEqual({
        all: 2,
        live: 1,
        viewed: 1,
        never_viewed: 0,
        expiring_soon: 1,
        ended: 1,
      });
      expect(filterMinutesLinks(mixedLinks, 'all', NOW)).toHaveLength(2);
      expect(filterOrgMinutesLinks(mixedLinks, 'all', 'valid', NOW)).toEqual([validLink]);

      // formatMinutesLinkInviteMessage guards null args, missing labels, and throwing getters.
      expect(formatMinutesLinkInviteMessage(null as unknown as { url: string; labels: { intro: string; expiresLine: string } })).toBe('');
      expect(
        formatMinutesLinkInviteMessage({
          url: `https://app.example.test/-/minutes#${TOKEN}`,
          labels: null as unknown as { intro: string; expiresLine: string },
        }),
      ).toBe(`https://app.example.test/-/minutes#${TOKEN}`);
      expect(
        formatMinutesLinkInviteMessage({
          url: `https://app.example.test/-/minutes#${TOKEN}`,
          labels: Object.defineProperties({}, { intro: { get: boomGetter }, expiresLine: { get: boomGetter } }) as {
            intro: string;
            expiresLine: string;
          },
        }),
      ).toBe(`https://app.example.test/-/minutes#${TOKEN}`);

      // summarizeVersionSegments & filterVersionSegments guard null/non-array/throwing entries & draft getters.
      expect(
        summarizeVersionSegments(
          null as unknown as { key: string }[],
          null as unknown as Record<string, string>,
          null as unknown as Pick<TranslationSegment, 'key' | 'state' | 'codes'>[],
        ),
      ).toEqual({ total: 0, filled: 0, missing: 0, refused: 0, flagged: 0, needsReview: 0 });
      expect(
        filterVersionSegments(
          'bad' as unknown as { key: string }[],
          'missing',
          null as unknown as Record<string, string>,
          'bad' as unknown as Pick<TranslationSegment, 'key' | 'state' | 'codes'>[],
        ),
      ).toEqual([]);

      const throwingSeg = Object.defineProperty({}, 'key', { enumerable: true, get: boomGetter }) as { key: string };
      const throwingDraft = Object.defineProperty({}, 'summary', { enumerable: true, get: boomGetter }) as Record<string, string>;
      const throwingTranslated = Object.defineProperties(
        {},
        { key: { enumerable: true, get: boomGetter }, state: { enumerable: true, get: boomGetter }, codes: { enumerable: true, get: boomGetter } },
      ) as Pick<TranslationSegment, 'key' | 'state' | 'codes'>;
      expect(
        summarizeVersionSegments(
          [null, 'x', throwingSeg, { key: 'summary' }] as unknown as { key: string }[],
          throwingDraft,
          [null, throwingTranslated, { key: 'summary', state: 'refused', codes: ['UNCHANGED'] }] as unknown as Pick<
            TranslationSegment,
            'key' | 'state' | 'codes'
          >[],
        ),
      ).toEqual({ total: 1, filled: 0, missing: 1, refused: 1, flagged: 0, needsReview: 1 });

      // formatPublishedMinutesVersionCopy guards missing version/original/labels and throwing getters.
      expect(
        formatPublishedMinutesVersionCopy(
          null as unknown as Pick<MinutesVersion, 'segments'>,
          null as unknown as { decisions: string[]; items: { id: string; title: string }[] },
          null as unknown as { heading: string; decisions: string; items: string; note: string },
        ),
      ).toBe('');
      expect(
        formatPublishedMinutesVersionCopy(
          {
            segments: [
              null as unknown as { key: string; text: string },
              Object.defineProperties({}, { key: { get: boomGetter }, text: { get: boomGetter } }) as { key: string; text: string },
              { key: 'summary', text: 'Safe summary' },
            ],
          },
          null as unknown as { decisions: string[]; items: { id: string; title: string }[] },
          null as unknown as { heading: string; decisions: string; items: string; note: string },
        ),
      ).toBe('Safe summary');

      // Throwing element getter in original.decisions does not shift or truncate decision indices.
      const throwingDecisions: string[] = [];
      Object.defineProperty(throwingDecisions, 0, { enumerable: true, get: boomGetter });
      throwingDecisions[1] = 'D1';
      expect(
        formatPublishedMinutesVersionCopy(
          {
            segments: [
              { key: 'decision:0', text: 'Keep pricing' },
              { key: 'decision:1', text: 'Ship Friday' },
            ],
          },
          { decisions: throwingDecisions, items: [] },
          { heading: 'Version', decisions: 'Decisions:', items: 'Items:', note: '' },
        ),
      ).toBe('Version\n\nDecisions:\n- Keep pricing\n- Ship Friday');

      // Follow-up helpers guard null/non-array/corrupt entries, missing labels, unknown filter, and throwing getters.
      const throwingRecipient = Object.defineProperties(
        {},
        { address: { enumerable: true, get: boomGetter }, repliedAt: { enumerable: true, get: boomGetter } },
      ) as FollowupReplies['recipients'][number];
      const mixedRecipients = [
        null,
        42,
        [],
        throwingRecipient,
        { address: 'lan@example.test', repliedAt: null, conversationId: null },
      ] as unknown as FollowupReplies['recipients'];
      expect(countFollowupRecipients(null as unknown as FollowupReplies['recipients'])).toEqual({ all: 0, replied: 0, awaiting: 0 });
      expect(countFollowupRecipients(mixedRecipients)).toEqual({ all: 2, replied: 0, awaiting: 2 });
      expect(filterFollowupRecipients(null as unknown as FollowupReplies['recipients'], 'all')).toEqual([]);
      expect(
        formatFollowupAwaitingCopy(
          mixedRecipients,
          null as unknown as { heading: string; status: string },
        ),
      ).toBe('- lan@example.test');

      const throwingVyItem = Object.defineProperties(
        {},
        {
          title: { enumerable: true, get: boomGetter },
          status: { enumerable: true, get: boomGetter },
          quote: { enumerable: true, get: boomGetter },
          address: { enumerable: true, get: boomGetter },
        },
      ) as FollowupReplyCheckAnswer['items'][number];
      const mixedVyItems = [
        null,
        'bad',
        throwingVyItem,
        { itemId: ITEM_1, title: 'Send file', status: 'confirmed' as const, quote: null, address: null, conversationId: null, repliedAt: null },
      ] as unknown as FollowupReplyCheckAnswer['items'];
      expect(countFollowupVyItems(null as unknown as FollowupReplyCheckAnswer['items'])).toEqual({
        all: 0,
        confirmed: 0,
        disputed: 0,
        no_word: 0,
      });
      expect(countFollowupVyItems(mixedVyItems)).toEqual({ all: 2, confirmed: 1, disputed: 0, no_word: 0 });
      expect(filterFollowupVyItems(mixedVyItems, 'unknown' as unknown as FollowupVyItemFilter)).toEqual([]);
      expect(
        formatFollowupVyStatusCopy(
          mixedVyItems,
          null as unknown as {
            heading: string;
            draftLabel: string;
            statusLabels: Record<'confirmed' | 'disputed' | 'no_word', string>;
          },
        ),
      ).toBe('- Send file');
    });

    it('clamps computeZaloBudget inputs to safe integer bounds and remains finite and accurate at extremes', () => {
      const hugeMax = computeZaloBudget(100, Number.MAX_VALUE);
      expect(hugeMax).toEqual({
        length: 100,
        max: Number.MAX_SAFE_INTEGER,
        remaining: Number.MAX_SAFE_INTEGER - 100,
        percent: 0,
        tone: 'ok',
      });
      expect(Number.isSafeInteger(hugeMax.max)).toBe(true);
      expect(Number.isSafeInteger(hugeMax.remaining)).toBe(true);

      const hugeLength = computeZaloBudget(Number.MAX_VALUE, 100);
      expect(hugeLength).toEqual({
        length: Number.MAX_SAFE_INTEGER,
        max: 100,
        remaining: 100 - Number.MAX_SAFE_INTEGER,
        percent: 100,
        tone: 'over',
      });
      expect(Number.isSafeInteger(hugeLength.length)).toBe(true);
      expect(Number.isSafeInteger(hugeLength.remaining)).toBe(true);

      const equalSafeMax = computeZaloBudget(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      expect(equalSafeMax).toEqual({
        length: Number.MAX_SAFE_INTEGER,
        max: Number.MAX_SAFE_INTEGER,
        remaining: 0,
        percent: 100,
        tone: 'near',
      });

      const infOverHugeMax = computeZaloBudget(Number.POSITIVE_INFINITY, Number.MAX_VALUE);
      expect(infOverHugeMax.max).toBe(Number.MAX_SAFE_INTEGER);
      expect(Number.isFinite(infOverHugeMax.length)).toBe(true);
      expect(infOverHugeMax.remaining).toBe(-1);
      expect(infOverHugeMax.percent).toBe(100);
      expect(infOverHugeMax.tone).toBe('over');

      expect(computeZaloBudget(null as unknown as number, undefined as unknown as number)).toEqual({
        length: 0,
        max: MEETING_ZALO_DRAFT_MAX,
        remaining: MEETING_ZALO_DRAFT_MAX,
        percent: 0,
        tone: 'ok',
      });
    });

    it('sanitizes, drops blank/invisible/non-string keys, preserves UUID item IDs, and deduplicates NFC equivalents in selectAllZaloKeys', () => {
      expect(normalizeZaloKey('Ho\u0323p\u200B\r\nTua\u0302\u0300n')).toBe('Họp\nTuần');
      expect(normalizeZaloKey('\u200B\u2800')).toBe('');
      expect(normalizeZaloKey(null)).toBe('');
      expect(selectAllZaloKeys(null as unknown as string[])).toEqual([]);
      expect(selectAllZaloKeys('not-an-array' as unknown as string[])).toEqual([]);

      const keys = [
        'Họp tuần',
        'Ho\u0323p tua\u0302\u0300n', // NFD equivalent of 'Họp tuần'
        '  Họp tuần\u200B\u2800\u{E0001}  ', // Same after stripping invisible & trimming
        ITEM_1, // Action item UUID MUST be preserved
        ` ${ITEM_1}\u034F `, // Duplicate UUID with invisible char
        '',
        '   ',
        '\u200B\u2800\u3164\u0007\u202E\u{E007F}',
        null,
        undefined,
        123,
        {},
        'Cho\u0302\u0301t gia\u0301',
        'Do\u0300ng 1\nDo\u0300ng 2',
        'Dòng 1\r\nDòng 2',
      ] as unknown as string[];

      const selected = selectAllZaloKeys(keys);
      expect(selected).toEqual(['Họp tuần', ITEM_1, 'Chốt giá', 'Dòng 1\nDòng 2']);
      for (const k of selected) {
        expect(k).toBe(k.normalize('NFC'));
      }

      // Throwing array element getter does not crash selectAllZaloKeys.
      const throwingArray: unknown[] = ['Alpha'];
      Object.defineProperty(throwingArray, 1, {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      throwingArray[2] = 'Beta';
      expect(selectAllZaloKeys(throwingArray as string[])).toEqual(['Alpha', 'Beta']);
    });
  });
});
