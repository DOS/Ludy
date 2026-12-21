// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for the mobile CatchUpCard hardening (#11357): strict user binding, numeric
// bounds, item dedupe, Hermes-safe text scrubbing, the UTC+7 day fallback, cache purge wiring,
// alert live regions and Vy/Copy/Share mutual exclusion.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clampCatchUpRetryAfter,
  isBoundCatchUpUser,
  normalizeCatchUpUserId,
  safeCatchUpCount,
  sanitizeCatchUpAnswer,
  sanitizeCatchUpItems,
  todayVietnamIso,
} from '../src/screens/meetings/catch-up-hardening.ts';
import type { CatchUpAnswer, CatchUpYourItem } from '../src/screens/meetings/model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const CARD_SRC = readFileSync(
  join(MOBILE_ROOT, 'src/screens/meetings/CatchUpCard.tsx'),
  'utf8',
);
const HELPER_SRC = readFileSync(
  join(MOBILE_ROOT, 'src/screens/meetings/catch-up-hardening.ts'),
  'utf8',
);

const USER = '00000000-0000-4000-8000-000000000101';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const ITEM_2 = '00000000-0000-4000-8000-000000000402';

function item(overrides: Partial<CatchUpYourItem> = {}): CatchUpYourItem {
  return {
    itemId: ITEM_1,
    title: 'Gửi báo giá quý 4',
    who: 'Minh',
    when: '2026-12-18',
    whenDate: '2026-12-18',
    status: 'accepted',
    taskId: null,
    matchedBy: 'user_id',
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CatchUpCard hardening helpers (#11357)', () => {
  it('fails closed on a null, blank or mismatched bound user and normalizes case/whitespace', () => {
    expect(normalizeCatchUpUserId(null)).toBe('');
    expect(normalizeCatchUpUserId('   ')).toBe('');
    expect(normalizeCatchUpUserId(42)).toBe('');
    expect(normalizeCatchUpUserId(`  ${USER.toUpperCase()} `)).toBe(USER);

    expect(isBoundCatchUpUser(null, '')).toBe(false);
    expect(isBoundCatchUpUser('', '')).toBe(false);
    expect(isBoundCatchUpUser(USER, '')).toBe(false);
    expect(isBoundCatchUpUser(null, USER)).toBe(false);
    expect(isBoundCatchUpUser('00000000-0000-4000-8000-000000000102', USER)).toBe(false);
    expect(isBoundCatchUpUser(` ${USER.toUpperCase()}`, USER)).toBe(true);
  });

  it('bounds retry-after to 1..3600 whole seconds and counts to finite non-negative integers', () => {
    expect(clampCatchUpRetryAfter(null)).toBeNull();
    expect(clampCatchUpRetryAfter(0)).toBeNull();
    expect(clampCatchUpRetryAfter(-5)).toBeNull();
    expect(clampCatchUpRetryAfter(Number.NaN)).toBeNull();
    expect(clampCatchUpRetryAfter(Number.POSITIVE_INFINITY)).toBeNull();
    expect(clampCatchUpRetryAfter('30')).toBeNull();
    expect(clampCatchUpRetryAfter(0.2)).toBe(1);
    expect(clampCatchUpRetryAfter(12.1)).toBe(13);
    expect(clampCatchUpRetryAfter(999_999)).toBe(3600);

    expect(safeCatchUpCount(-1)).toBe(0);
    expect(safeCatchUpCount(Number.NaN)).toBe(0);
    expect(safeCatchUpCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(safeCatchUpCount('3')).toBe(0);
    expect(safeCatchUpCount(4.9)).toBe(4);
  });

  it('dedupes items by normalized itemId, keeps blank ids apart, and scrubs bidi/control text', () => {
    const items = sanitizeCatchUpItems([
      item({ title: 'Ch\u202Eốt\u200B kế hoạch\u0007', who: 'A\u2066n', when: ' mai\u0000 ' }),
      item({ itemId: ` ${ITEM_1.toUpperCase()} `, title: 'duplicate' }),
      item({ itemId: '', title: 'blank one' }),
      item({ itemId: '  ', title: 'blank two' }),
      item({ itemId: ITEM_2, whenDate: '\u200B', who: '\u200B' }),
    ]);
    expect(items.map((it) => it.title)).toEqual([
      'Chốt kế hoạch',
      'blank one',
      'blank two',
      'Gửi báo giá quý 4',
    ]);
    expect(new Set(items.map((it) => it.renderKey)).size).toBe(items.length);
    expect(items[0]?.who).toBe('An');
    expect(items[0]?.when).toBe('mai');
    expect(items[3]?.whenDate).toBeNull();
    expect(items[3]?.who).toBe('');
    expect(sanitizeCatchUpItems(undefined)).toEqual([]);
  });

  it('scrubs Vy line text and bounds dropped and decision cite indexes', () => {
    const answer: CatchUpAnswer = {
      state: 'written',
      errorCode: null,
      dropped: Number.NaN,
      lines: [
        { text: 'Nh\u202Eóm đã chốt\u200F', cite: { kind: 'decision', index: -3 } },
        { text: 'Việc\u0085mới', cite: { kind: 'item', itemId: ITEM_1 } },
      ],
    };
    const out = sanitizeCatchUpAnswer(answer);
    expect(out?.dropped).toBe(0);
    expect(out?.lines[0]?.text).toBe('Nhóm đã chốt');
    expect(out?.lines[0]?.cite).toEqual({ kind: 'decision', index: 0 });
    expect(out?.lines[1]?.text).toBe('Việc mới');
    expect(sanitizeCatchUpAnswer(null)).toBeNull();
    const failed: CatchUpAnswer = { state: 'failed', errorCode: 'x', lines: [], dropped: 0 };
    expect(sanitizeCatchUpAnswer(failed)).toBe(failed);
  });

  it('falls back to the UTC+7 Vietnam day (not UTC) when Intl timezone support is missing', () => {
    // 2026-12-21T18:30Z is already 2026-12-22 01:30 in Vietnam.
    const lateUtc = Date.UTC(2026, 11, 21, 18, 30);
    expect(todayVietnamIso(lateUtc)).toBe('2026-12-22');
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function throwingFormat() {
      throw new RangeError('Unsupported time zone');
    });
    expect(todayVietnamIso(lateUtc)).toBe('2026-12-22');
    expect(todayVietnamIso(Date.UTC(2026, 11, 21, 16, 59))).toBe('2026-12-21');
  });
});

describe('CatchUpCard source wiring (#11357)', () => {
  it('uses only Hermes-safe regex syntax', () => {
    for (const src of [CARD_SRC, HELPER_SRC]) {
      expect(src).not.toMatch(/\\[pP]\{/);
      expect(src).not.toContain('(?<=');
      expect(src).not.toContain('(?<!');
      expect(src).not.toContain('\u2014');
    }
  });

  it('binds the query key, scope and tenant checks to the normalized user and fails closed', () => {
    expect(CARD_SRC).toContain(
      '[...CATCH_UP_QUERY_ROOT, serverUrl, orgSlug, normalizedUserId, normalizedMeetingId]',
    );
    expect(CARD_SRC).toContain("normalizedUserId !== ''");
    expect(CARD_SRC.match(/isBoundCatchUpUser\(bound, normalizedUserId\)/g)?.length).toBe(2);
    expect(CARD_SRC).not.toContain('bound === userId');
    expect(CARD_SRC).toContain('staleSession: true');
  });

  it('purges the catch-up cache on revocation, redaction, terminal errors and session change', () => {
    expect(CARD_SRC).toContain('useQueryClient()');
    // revoked/restricted/ineligible, two terminal status errors, two terminal Vy outcomes
    expect(
      CARD_SRC.match(/removeQueries\(\{ queryKey: statusQueryKey, exact: true \}\)/g)?.length,
    ).toBe(5);
    // sign-out, account/org switch or epoch bump drops every cached catch-up for that user
    expect(CARD_SRC).toContain('queryKey: [...CATCH_UP_QUERY_ROOT, serverUrl, orgSlug, normalizedUserId]');
    // redaction keeps the marker but drops cached items
    expect(CARD_SRC).toContain('{ ...prev, yourItems: [] }');
  });

  it('announces errors as alerts and keeps Vy and Copy/Share mutually exclusive', () => {
    expect(CARD_SRC.match(/<Banner tone="danger" accessibilityRole="alert">/g)?.length).toBe(4);
    expect(CARD_SRC).toContain('accessibilityLiveRegion="polite"');
    expect(CARD_SRC).toContain('disabled={vyLoading || isReadOnly || sharingMode !== null}');
    expect(CARD_SRC.match(/disabled=\{sharingMode !== null \|\| vyLoading\}/g)?.length).toBe(2);
    expect(CARD_SRC).toContain("accessibilityLabel={t('meetings.detail.catchUp.copyButton')}");
    expect(CARD_SRC).toContain("accessibilityLabel={t('meetings.detail.catchUp.shareButton')}");
    expect(CARD_SRC).toContain("accessibilityLabel={t('meetings.detail.catchUp.vyButton')}");
    expect(CARD_SRC).toContain("accessibilityLabel={t('meetings.prep.retry')}");
  });
});
