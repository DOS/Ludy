// SPDX-License-Identifier: AGPL-3.0-only
// The features that read a meeting's lines in this module give the model no contact detail that the form it is SENT in makes, and no number that a cap cuts in the middle (#9110, #9072): the guard reads the cut
// form of each line (a cut can end right after a domain), and the caps are applied after the held-set, which is computed over everything read. The splits across lines are in minute-facts-hold.test.ts.
import { describe, expect, it } from 'vitest';
import {
  DEAL_MINUTES_DECISIONS_MAX,
  DEAL_MINUTES_ITEMS_MAX,
  DEAL_MINUTES_LINE_CHARS,
  MEETING_PORTAL_UPDATE_DECISIONS_MAX,
  MEETING_PORTAL_UPDATE_ITEMS_MAX,
  QUOTE_CHECK_DECISIONS_MAX,
  QUOTE_CHECK_ITEMS_MAX,
  QUOTE_CHECK_LINE_CHARS_MAX,
} from '@ludy/kernel-contract';
import { dealMinutesLines } from '../src/deal-minutes.ts';
import { portalUpdateFacts } from '../src/portal-update.ts';
import { quoteCheckMeetingFacts } from '../src/quote-check.ts';

const row = (n: number, title: string) => ({ id: `0198a0b4-3c5d-7e6f-8a9b-${String(n).padStart(12, '0')}`, title, who_drafted: 'An', when_drafted: 'thứ Sáu' });
const HEAD = 'Khách hỏi giá ';
// A line whose cut at `max` units ends exactly on the domain, with the rest of the number cut away.
const padded = (max: number, domain: string, tail: string): string => `${HEAD}${'a'.repeat(max - HEAD.length - 1 - domain.length)} ${domain}${tail}`;
const DOMAINS: ReadonlyArray<readonly [string, string]> = [
  ['acme.com', '1 rồi'],
  ['congty.vn', '2024 rồi'],
  ['shopee.vn', '5 rồi'],
];

describe('the form that is sent is the form that is read', () => {
  it('deal minutes keep out a decision, an item and a summary whose cut ends on a domain', () => {
    for (const [domain, tail] of DOMAINS) {
      const text = padded(DEAL_MINUTES_LINE_CHARS, domain, tail);
      const lines = dealMinutesLines({ summary: '', decisions: [text, 'Chốt 20 bộ'], items: [text, 'Soạn hợp đồng'] });
      expect(lines.map((l) => l.text), domain).toEqual(['Chốt 20 bộ', 'Soạn hợp đồng']);
    }
  });

  it('the quote check keeps out a decision and an item whose cut ends on a domain', () => {
    for (const [domain, tail] of DOMAINS) {
      const text = padded(QUOTE_CHECK_LINE_CHARS_MAX, domain, tail);
      const out = quoteCheckMeetingFacts([text, 'Chốt 20 bộ'], [row(1, text), row(2, 'Soạn hợp đồng')]);
      expect(out.decisions.map((d) => d.text), domain).toEqual(['Chốt 20 bộ']);
      expect(out.items.map((i) => i.title), domain).toEqual(['Soạn hợp đồng']);
      expect(out.cut).toBe(0);
    }
  });
});

describe('the caps are applied after the held-set', () => {
  it('deal minutes: a number cut in the middle by the cap of decisions is held with its other half', () => {
    const decisions = [...Array.from({ length: DEAL_MINUTES_DECISIONS_MAX - 1 }, (_, i) => `Quyết định số ${i + 1}.`), 'Gọi 0901', '234 567'];
    const lines = dealMinutesLines({ summary: '', decisions, items: [] });
    expect(lines.filter((l) => l.kind === 'decision')).toHaveLength(DEAL_MINUTES_DECISIONS_MAX - 1);
    expect(JSON.stringify(lines)).not.toContain('0901');
  });

  it('deal minutes: a left-out item takes no place under the cap of items', () => {
    const items = ['Gọi 0901234567', ...Array.from({ length: DEAL_MINUTES_ITEMS_MAX }, (_, i) => `Việc ${i + 1}`)];
    expect(dealMinutesLines({ summary: '', decisions: [], items }).filter((l) => l.kind === 'item')).toHaveLength(DEAL_MINUTES_ITEMS_MAX);
  });

  it('the quote check: a left-out line is not counted as cut, and a capped one is', () => {
    const decisions = [...Array.from({ length: QUOTE_CHECK_DECISIONS_MAX - 1 }, (_, i) => `Quyết định số ${i + 1}.`), 'Gọi 0901', '234 567'];
    const out = quoteCheckMeetingFacts(decisions, []);
    expect(out.decisions).toHaveLength(QUOTE_CHECK_DECISIONS_MAX - 1);
    expect(JSON.stringify(out)).not.toContain('0901');
    expect(out.cut).toBe(0);
    const titles = ['Gọi 0901234567', ...Array.from({ length: QUOTE_CHECK_ITEMS_MAX + 1 }, (_, i) => `Việc ${i + 1}`)];
    const capped = quoteCheckMeetingFacts([], titles.map((title, i) => row(i + 1, title)));
    expect(capped.items).toHaveLength(QUOTE_CHECK_ITEMS_MAX);
    expect(capped.cut).toBe(1);
  });

  it('the portal update: a number cut in the middle by the cap of decisions or of items is held with its other half', () => {
    const decisions = [...Array.from({ length: MEETING_PORTAL_UPDATE_DECISIONS_MAX - 1 }, (_, i) => `Quyết định số ${i + 1}.`), 'Gọi 0901', '234 567'];
    const got = portalUpdateFacts({ summary: '', decisions, items: [] });
    expect(got.decisions).toHaveLength(MEETING_PORTAL_UPDATE_DECISIONS_MAX - 1);
    expect(got.decisions.join(' ')).not.toContain('0901');
    expect(got.decisionsHeld).toBe(2);
    const titles = [...Array.from({ length: MEETING_PORTAL_UPDATE_ITEMS_MAX - 1 }, (_, i) => `Việc ${i + 1}`), 'Gọi 0901', '234 567'];
    const items = portalUpdateFacts({ summary: '', decisions: [], items: titles.map((title, i) => ({ id: String(i), title, whenDate: null })) }).items;
    // The caller applies the cap of items to the ones kept; the read has one row more than the cap, so the second half of the number is in what the guard looked at.
    expect(items).toHaveLength(MEETING_PORTAL_UPDATE_ITEMS_MAX - 1);
    expect(JSON.stringify(items)).not.toContain('0901');
  });
});
