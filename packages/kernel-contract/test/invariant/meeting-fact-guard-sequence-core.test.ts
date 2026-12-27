// SPDX-License-Identifier: AGPL-3.0-only
// Must-hold security cases for the whole-sequence phase, post-guard cut-edge trimming, and cross-meeting sent-order checks in the shared meeting fact guard (#9150, gaps G1 to G5), kept where the invariant suite runs
// them from the base branch so a future pull request cannot weaken deep-nesting holds, multi-fact splits, sent-form joins, cut-edge removal, cross-meeting checks, or fail-closed work/round bounds.
// Self-contained: imports only vitest and the contract modules under test; zero external fixtures, zero honest/keep or timing rows.
import { describe, expect, it } from 'vitest';
import { factFlat, factsHeldBack, leaveOutCutEdge, sentInRounds } from '../../src/meeting-fact-guard.ts';
import { customerVoiceLines, type CustomerVoiceMeeting } from '../../src/meeting-customer-voice.ts';
import { projectStatusLines, type ProjectStatusMeeting } from '../../src/meeting-project-status.ts';

const idOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const bare = (text: string): boolean => /\b[a-z0-9-]+\.(?:vn|com)\b|\bbit\.ly\//iu.test(text);

describe('factsHeldBack security invariants: G1 nested layers and G2 multi-fact splits (#9150)', () => {
  it('G1: holds the outermost pair across four nested layers beyond MAX_PASSES', () => {
    const nested = ['Gọi 0951', 'Gọi 0941', 'Gọi 0931', 'Gọi 0921', 'lan@', 'example.com', '234 562 nhé', '234 563 nhé', '234 564 nhé', '234 565 nhé'];
    expect(factsHeldBack(nested)).toEqual(nested.map(() => true));
  });

  it('G1 fail-closed: holds every remaining fact when nesting exceeds SEQUENCE_ROUNDS_MAX', () => {
    const layers = 9;
    const nested = [
      ...Array.from({ length: layers }, (_, l) => `Gọi 09${l}1`),
      'lan@',
      'example.com',
      ...Array.from({ length: layers }, (_, l) => `234 56${layers - 1 - l} nhé`),
    ];
    expect(factsHeldBack(nested).every(Boolean)).toBe(true);
  });

  it('G2: holds phone numbers, email addresses, and long digit runs split across four or more facts', () => {
    expect(factsHeldBack(['Gọi', '09', '01', '23', '45', '67', '89']).slice(1)).toEqual([true, true, true, true, true, true]);
    const address = ['Gửi', 'cho', 'lan', '@', 'cong', 'ty', '.', 'vn'];
    expect(factsHeldBack(address, { holdsLink: bare }).slice(2)).toEqual([true, true, true, true, true, true]);
    const digits = Array.from({ length: 12 }, (_, i) => String(i % 10));
    expect(factsHeldBack(['Khách chê giá', ...digits, 'Giao thứ Sáu']).slice(1, 11).every(Boolean)).toBe(true);
  });

  it('G2 non-monotone, capitalized fragments, scheme/phone edges, and non-ASCII/CJK numerals are all held', () => {
    // Non-monotone trailing fragments glued after a split bare domain must not mask the inner 4-fact domain.
    for (const trailing of ['2 đơn hàng', '1 bộ', '-gia', '.pdf', 'x']) {
      expect(factsHeldBack(['Xem acme', '.', 'v', 'n', trailing]).slice(0, 4), trailing).toEqual([true, true, true, true]);
    }
    expect(factsHeldBack(['Xem 360', '.', 'v', 'n', '2 đơn hàng']).slice(0, 4)).toEqual([true, true, true, true]);

    // Capitalized fragments inside split emails or domains must not be separated by sentence spacing.
    expect(factsHeldBack(['Gửi cho lan@a', 'Cong', 'ty', '.', 'e'])).toEqual([true, true, true, true, true]);
    expect(factsHeldBack(['Gửi cho lan@a', 'b', 'c.', ' Vn nhé'])).toEqual([true, true, true, true]);
    expect(factsHeldBack(['Xem acme', '.', ' Vn nhé'])).toEqual([true, true, true]);
    expect(factsHeldBack(['Xem acme', '.', ' V', 'n nhé'])).toEqual([true, true, true, true]);

    // Monotonicity vs origin/dev: trimmed pair must not suppress overlapping triple holds.
    expect(factsHeldBack(['Gửi lan@a. ', 'Cong gửi bob@x ', 'bc ', '.pdf']).slice(1)).toEqual([true, true, true]);

    // Long tokens carrying scheme prefixes/continuations, unspaced `@`-host continuations, phone-context words, or non-ASCII/CJK numerals must still join in stretches.
    expect(factsHeldBack(['link=htt', 'ps', ':', '//example'])).toEqual([true, true, true, true]);
    expect(factsHeldBack(['xemhttp', 's', ':', '//'])).toEqual([true, true, true, true]);
    expect(factsHeldBack(['khachhangh', 'ttp', ':', '//example'])).toEqual([true, true, true, true]);
    expect(factsHeldBack(['khachhangw', 'w', 'w', '.'])).toEqual([true, true, true, true]);
    expect(factsHeldBack(['Gửi lan@abc', 'defghij', 'klmnopq', '.x'])).toEqual([true, true, true, true]);
    expect(factsHeldBack(['Gửi lan@abc', 'defghij', 'klmnopq', '.pdf'])).toEqual([true, true, true, true]);
    expect(factsHeldBack(['Gửi lan@abc', 'def_ghij', 'klmnopq', 'rstuvwx', '.pdf'])).toEqual([true, true, true, true, true]);
    expect(factsHeldBack(['Gửi lan@abc', 'defghij', 'côngtyvn', '.x'])).toEqual([true, true, true, true]);
    expect(factsHeldBack(['whatsapp', 'em', '912/', '345/678'])).toEqual([true, true, true, true]);
    expect(factsHeldBack(['khachhang၀၉၀၁', '၂', '၃', '၄'])).toEqual([true, true, true, true]);
    expect(factsHeldBack(['khachhang〇九〇一', '二', '三', '四'])).toEqual([true, true, true, true]);
  });
});

describe('factsHeldBack security invariants: G3 sent-form join after 300-char truncation (#9150)', () => {
  it('holds two facts whose contact detail only appears in their sent 300-char forms (default and share-check ellipsis)', () => {
    // Raw text has words after '0901' past character 300, so joining raw pairs does not form a phone number;
    // the 300-unit sent form ends at '0901' (or '0901…' -> '0901...' in NFKC) right before '234 567 nhé'.
    const defaultCut = `${'a'.repeat(295)} 0901 rồi nói thêm nhiều chữ nữa`;
    expect(factsHeldBack([defaultCut, '234 567 nhé'])).toEqual([true, true]);

    const ellipsisCut = `${'a'.repeat(294)} 0901 rồi nói thêm nhiều chữ nữa`;
    expect(factsHeldBack([ellipsisCut, '234 567 nhé'], {}, { shown: (value) => factFlat(value, 300, true) })).toEqual([true, true]);
  });
});

describe('leaveOutCutEdge security invariants: G4 post-guard cut-edge trimming (#9150)', () => {
  const ordinary = (count: number): string[] => Array.from({ length: count }, (_, i) => `Khách ${i + 1} chê giá và cần giao nhanh`);
  const voiceOf = (facts: string[], cut = true): CustomerVoiceMeeting => ({
    meetingId: idOf(1),
    title: 'Họp khách 1',
    startedAt: '2026-12-11T02:00:00.000Z',
    facts,
    hits: [],
    ...(cut ? { cut: true } : {}),
  });
  const statusOf = (facts: string[], cut = true): ProjectStatusMeeting => ({
    meetingId: idOf(1),
    title: 'Họp dự án 1',
    startedAt: '2026-12-09T03:00:00.000Z',
    facts: facts.map((text) => ({ kind: 'summary' as const, text })),
    open: [],
    openMore: 0,
    ...(cut ? { cut: true } : {}),
  });

  it('drops the last two facts plus trailing digit/@ facts (including full-width and non-ASCII digits) and fails closed on malformed inputs', () => {
    expect(leaveOutCutEdge(['Khách chê giá', 'Gọi 0901 2', '3', '4'], (text) => text)).toEqual(['Khách chê giá']);
    expect(leaveOutCutEdge(['Khách chê giá', 'Gửi cho lan@', 'x', 'y'], (text) => text)).toEqual(['Khách chê giá']);
    expect(leaveOutCutEdge(['Khách chê giá', 'Gọi ０９０１', 'x', 'y'], (text) => text)).toEqual(['Khách chê giá']);
    expect(leaveOutCutEdge(['Khách chê giá', 'Gọi ٠٩٠١', 'x', 'y'], (text) => text)).toEqual(['Khách chê giá']);
    expect(leaveOutCutEdge(['Khách chê giá', 'Gọi ၀၉၀၁', 'x', 'y'], (text) => text)).toEqual(['Khách chê giá']);
    expect(leaveOutCutEdge(['Khách chê giá', 'Gọi 〇九〇一', 'x', 'y'], (text) => text)).toEqual(['Khách chê giá']);
    expect(leaveOutCutEdge(['ok'], (text) => text)).toEqual([]);
    expect(leaveOutCutEdge(['ok1', 'ok2'], (text) => text)).toEqual([]);
    expect(leaveOutCutEdge(null as unknown as string[], (text) => text)).toEqual([]);
    expect(leaveOutCutEdge(['a', 'b', 'c'], null as unknown as (item: string) => string)).toEqual([]);
  });

  it('customerVoiceLines and projectStatusLines release zero pieces when a cap cuts a phone number or address over the last kept facts', () => {
    const cases: Array<{ name: string; tail: string[]; secrets: string[] }> = [
      { name: '3-fact phone tail', tail: ['Liên hệ chị Lan 0901 2', '3', '4'], secrets: ['0901'] },
      { name: '3-fact email tail', tail: ['Gửi cho lan', '@', 'congty'], secrets: ['lan', '@', 'congty'] },
      { name: '6-digit quiet phone tail', tail: ['Khách gọi 09', '01', '23'], secrets: ['09', '01', '23'] },
    ];
    for (const { name, tail, secrets } of cases) {
      const facts = [...ordinary(9), ...tail];
      const cvLines = customerVoiceLines({ meetings: [voiceOf(facts, true)], cut: true, empty: false }).map((line) => line.text);
      const psLines = projectStatusLines({ projectId: idOf(99), meetings: [statusOf(facts, true)], cut: true, empty: false }).map((line) => line.text);
      for (const secret of secrets) {
        expect(cvLines.join('|'), `customerVoice ${name}: ${secret}`).not.toContain(secret);
        expect(psLines.join('|'), `projectStatus ${name}: ${secret}`).not.toContain(secret);
      }
      expect(cvLines.length, `customerVoice ${name}`).toBeLessThanOrEqual(9);
      expect(psLines.length, `projectStatus ${name}`).toBeLessThanOrEqual(9);
    }
  });
});

describe('sentInRounds security invariants: G5 cross-meeting sequence checks and fail-closed bounds (#9150)', () => {
  const voiceOf = (n: number, facts: string[]): CustomerVoiceMeeting => ({
    meetingId: idOf(n),
    title: `Họp khách ${n}`,
    startedAt: `2026-12-${String(10 + n).padStart(2, '0')}T02:00:00.000Z`,
    facts,
    hits: [],
  });
  const statusOf = (n: number, facts: string[]): ProjectStatusMeeting => ({
    meetingId: idOf(n),
    title: `Họp dự án ${n}`,
    startedAt: `2026-12-${String(10 - n).padStart(2, '0')}T03:00:00.000Z`,
    facts: facts.map((text) => ({ kind: 'summary' as const, text })),
    open: [],
    openMore: 0,
  });

  it('holds phone numbers and addresses split across meetings in sentInRounds, customerVoiceLines, and projectStatusLines', () => {
    expect(sentInRounds([[{ text: 'Khách gọi 0901' }], [{ text: '234 567 nhé' }]], 60, 12)).toEqual([]);
    expect(sentInRounds([[{ text: 'Gửi về lan@' }], [{ text: 'congty.vn' }]], 60, 12, { holdsLink: bare })).toEqual([]);
    // Single-entry list with a direct contact detail is still held.
    expect(sentInRounds([[{ text: 'Gọi 0901234567' }]], 60, 12)).toEqual([]);

    const a = ['Khách chê giá', 'Khách gọi 0901'];
    const b = ['Khách cần giao nhanh', '234 567 nhé'];
    const cvJoined = customerVoiceLines({ meetings: [voiceOf(1, a), voiceOf(2, b)], cut: false, empty: false })
      .map((line) => line.text)
      .join('|');
    expect(cvJoined).not.toContain('0901');
    expect(cvJoined).not.toContain('234 567');

    const psJoined = projectStatusLines({ projectId: idOf(99), meetings: [statusOf(1, a), statusOf(2, b)], cut: false, empty: false })
      .map((line) => line.text)
      .join('|');
    expect(psJoined).not.toContain('0901');
    expect(psJoined).not.toContain('234 567');

    // Removing a cross-meeting split link ('Xem trang.' + 'vn/gia') makes 'Gọi 0901' and '234 567 nhé' newly adjacent within meeting 0: both must be held too.
    const withinReExposed = sentInRounds(
      [
        [{ text: 'Gọi 0901' }, { text: 'Xem trang.' }, { text: '234 567 nhé' }],
        [{ text: 'Khách cần giao nhanh' }, { text: 'vn/gia' }, { text: 'Hợp đồng đã chốt' }],
      ],
      60,
      12,
      { holdsLink: bare },
    );
    const reExposedText = withinReExposed.map(({ entry }) => entry.text).join('|');
    expect(reExposedText).not.toContain('0901');
    expect(reExposedText).not.toContain('234 567');
    expect(reExposedText).not.toContain('trang.');
    expect(reExposedText).not.toContain('vn/gia');
  });

  it('fails closed to an empty list when cross-meeting holds exceed SENT_ROUNDS_MAX or inputs are malformed', () => {
    // Each round exposes a new cross-meeting pair ('Khách gọi 0901' + '234 567 nhé') across 7 rounds (> SENT_ROUNDS_MAX = 6).
    const listA = [...Array.from({ length: 7 }, () => ({ text: 'Khách gọi 0901' })), { text: 'Khách chê giá' }];
    const listB = [...Array.from({ length: 7 }, () => ({ text: '234 567 nhé' })), { text: 'Khách cần giao nhanh' }];
    expect(sentInRounds([listA, listB], 2, 12)).toEqual([]);

    expect(sentInRounds(null as unknown as ReadonlyArray<readonly { text: string }[]>, 60, 12)).toEqual([]);
    expect(sentInRounds([[{ text: 'Khách chê giá' }]], 0, 12)).toEqual([]);
    expect(sentInRounds([[{ text: 'Khách chê giá' }]], Number.NaN, 12)).toEqual([]);
    expect(sentInRounds([[{ text: 'Khách chê giá' }]], 60, -1)).toEqual([]);
  });
});
