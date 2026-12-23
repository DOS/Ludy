// SPDX-License-Identifier: AGPL-3.0-only
// Pure-helper and static-source tests for the MeetingLinksCard hardening (#11470). The rendered
// behavior (cache purge, unbound sessions, stale callbacks, banners) is in meeting-links-card.test.ts.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Pressable: () => null,
  Text: () => null,
  TextInput: () => null,
  View: () => null,
}));
vi.mock('../src/runtime.ts', () => ({
  clientFor: vi.fn(),
  meetingsCache: { epoch: () => 1 },
  session: {},
  t: (key: string) => key,
}));
vi.mock('../src/ui/parts.tsx', () => ({
  Badge: () => null,
  Banner: () => null,
  Body: () => null,
  ChoiceChip: () => null,
  PrimaryButton: () => null,
  SecondaryButton: () => null,
  SectionHeading: () => null,
}));
vi.mock('../src/ui/theme.ts', () => ({ styles: {}, usePalette: () => ({}) }));
vi.mock('../src/screens/meetings/actions.ts', () => ({}));

import {
  buildMeetingLinksScope,
  classifyMeetingLinkSuggestionError,
  isStrictMeetingLinksUserMatch,
  MEETING_LINKS_RETRY_SECONDS_MAX,
  meetingLinksPurgeFilters,
  safeMeetingDealName,
  safeMeetingLinksRetrySeconds,
  safeMeetingLinkText,
} from '../src/screens/meetings/MeetingLinksCard.tsx';

const USER = 'abcdef00-0000-4000-8000-000000000101';
const UNNAMED = 'Chưa có tên';
const cardSrc = readFileSync(
  join(import.meta.dirname, '../src/screens/meetings/MeetingLinksCard.tsx'),
  'utf8',
);

describe('MeetingLinksCard hardening helpers', () => {
  it('fails closed on a missing or blank user and compares IDs trimmed and case-insensitively', () => {
    expect(isStrictMeetingLinksUserMatch(null, null)).toBe(false);
    expect(isStrictMeetingLinksUserMatch(undefined, undefined)).toBe(false);
    expect(isStrictMeetingLinksUserMatch('', '')).toBe(false);
    expect(isStrictMeetingLinksUserMatch('  ', ' ')).toBe(false);
    expect(isStrictMeetingLinksUserMatch(null, USER)).toBe(false);
    expect(isStrictMeetingLinksUserMatch(USER, null)).toBe(false);
    expect(isStrictMeetingLinksUserMatch(USER.toUpperCase(), ` ${USER} `)).toBe(true);
    expect(isStrictMeetingLinksUserMatch(USER, USER.replace('101', '102'))).toBe(false);
  });

  it('builds scopes that cannot collide across field boundaries', () => {
    expect(buildMeetingLinksScope('https://a', 'b:c', 'd', 'e')).not.toBe(
      buildMeetingLinksScope('https://a', 'b', 'c:d', 'e'),
    );
    expect(buildMeetingLinksScope('s', 'o', null, 'm')).toBe(['s', 'o', '', 'm'].join('\0'));
  });

  it('covers all six card caches of one tenant and user', () => {
    const filters = meetingLinksPurgeFilters('s', 'o', 'u');
    expect(filters.map((f) => f.queryKey[1]).sort()).toEqual([
      'link-party-deals',
      'link-party-search',
      'link-projects',
      'link-suggestions',
      'link-targets',
      'links',
    ]);
    for (const { queryKey, exact } of filters) {
      expect(queryKey).toEqual(['meetings', queryKey[1], 's', 'o', 'u']);
      // The recorder screen's own link-targets entry has a longer key and must survive.
      expect(exact).toBe(queryKey[1] === 'link-targets');
    }
  });

  it('strips hidden characters, normalizes Vietnamese to NFC and falls back to unnamed', () => {
    const name = 'Công ty Hoa Sen';
    expect(safeMeetingLinkText(`\u202e${name.normalize('NFD')}\u200b\n`, UNNAMED)).toBe(name);
    for (const raw of [null, undefined, 7, '', ' \n ', '\u200b\u2066\ufeff', '\ud800']) {
      expect(safeMeetingLinkText(raw, UNNAMED)).toBe(UNNAMED);
    }
    expect(safeMeetingDealName('Gói\u200b Pro', 'Hoa Sen\u202e', UNNAMED)).toBe('Gói Pro (Hoa Sen)');
    expect(safeMeetingDealName('Gói Pro', '\u200b', UNNAMED)).toBe('Gói Pro');
    expect(safeMeetingDealName('\u200b', 'Hoa Sen', UNNAMED)).toBe(`${UNNAMED} (Hoa Sen)`);
  });

  it('bounds the rate-limit wait', () => {
    expect(MEETING_LINKS_RETRY_SECONDS_MAX).toBe(86_400);
    expect(safeMeetingLinksRetrySeconds(0.2)).toBe(1);
    expect(safeMeetingLinksRetrySeconds(86_400)).toBe(86_400);
    expect(safeMeetingLinksRetrySeconds(1e300)).toBe(86_400);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '30', null, undefined]) {
      expect(safeMeetingLinksRetrySeconds(bad)).toBeNull();
    }
    expect(
      classifyMeetingLinkSuggestionError({ reason: 'rate-limited', retryAfterSeconds: 1e9 }),
    ).toEqual({ kind: 'rate-limited', retryAfterSeconds: 86_400 });
  });
});

describe('MeetingLinksCard static invariants', () => {
  it('has no regex syntax Hermes rejects', () => {
    for (const token of ['\\p{', '\\P{', '(?<=', '(?<!']) {
      expect(cardSrc).not.toContain(token);
    }
  });

  it('gates all six queries on the strict user binding', () => {
    const enabled = cardSrc.match(/\benabled:\s*[\s\S]*?,\n/g) ?? [];
    expect(enabled).toHaveLength(6);
    for (const block of enabled) expect(block).toMatch(/enabled:\s*hasStrictUserBinding &&/);
  });

  it('gives every fixed danger or warn banner the assertive alert props', () => {
    const banners = cardSrc.match(/<Banner tone="(?:danger|warn)"[^>]*>/g) ?? [];
    expect(banners.length).toBeGreaterThanOrEqual(10);
    for (const banner of banners) expect(banner).toContain('{...ALERT_A11Y}');
  });
});
