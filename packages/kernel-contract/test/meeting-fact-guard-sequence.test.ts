// SPDX-License-Identifier: AGPL-3.0-only
// Honest/keep, non-over-hold, seeded corpus fuzz, and bounded-work/linearity tests for the whole-sequence phase of the shared fact guard and the sequence customer voice and project status send (#9150, gaps G1 to G5).
// Must-hold security cases are pinned in test/invariant/meeting-fact-guard-sequence-core.test.ts.
import { describe, expect, it } from 'vitest';
import { holdsContactDetail } from '../src/contact-detail.ts';
import { factFlat, factsHeldBack, leaveOutCutEdge, sentInRounds } from '../src/meeting-fact-guard.ts';
import { customerVoiceEligibleCount, customerVoiceLines, type CustomerVoiceMeeting } from '../src/meeting-customer-voice.ts';
import { projectStatusEligibleCount, projectStatusLines, type ProjectStatusMeeting } from '../src/meeting-project-status.ts';

const ids = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const bare = (text: string): boolean => /\b[a-z0-9-]+\.(?:vn|com)\b|\bbit\.ly\//iu.test(text);

describe('factsHeldBack: honest keeps around multi-fact runs and sequence-phase monotonicity (#9150)', () => {
  it('leaves ordinary lists and surrounding clean facts alone, and keeps what the pair and triple rules held', () => {
    expect(factsHeldBack(['Khách chê giá', 'Chốt 20 bộ', 'Giao trước ngày 15 tháng 12', 'Báo giá 120.000.000 đồng'])).toEqual([false, false, false, false]);
    expect(factsHeldBack(['Liên hệ chị Lan 0901 234', '567 nhé', 'Họp thứ Hai'])).toEqual([true, true, false]);
    expect(factsHeldBack(['Xem congty.', 'vn/gia', 'Khách chê giá'], { holdsLink: bare })).toEqual([true, true, false]);
    // Keeps Vietnamese sentence boundaries unglued even in the whole-sequence phase (leading space matches rawSentencesOf without tripping the pre-#9138 raw floor).
    expect(factsHeldBack(['Đã chốt xong.', ' Ai phụ trách?', 'Chốt giá xong.', ' Do đó giữ nguyên kế hoạch.'])).toEqual([false, false, false, false]);

    const address = ['Gửi', 'cho', 'lan', '@', 'cong', 'ty', '.', 'vn'];
    expect(factsHeldBack(address, { holdsLink: bare })[0]).toBe(false);

    const digits = Array.from({ length: 12 }, (_, i) => String(i % 10));
    const held = factsHeldBack(['Khách chê giá', ...digits, 'Giao thứ Sáu']);
    expect(held[0]).toBe(false);
    expect(held[held.length - 1]).toBe(false);
  });

  it('leaves what is sent with no contact detail in it, whatever the list (a seeded corpus of cut and joined pieces)', () => {
    let seed = 7;
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pieces = [
      '0901 ', '234', '567', '09', '01', '23', '45', '67', 'lan@', '@', 'congty', '.vn', 'congty.', 'vn/lienhe', ' ', 'xem ',
      'khách hài lòng', 'Gọi ', 'SĐT: ', '30 ', '34567', '. ', 'abc', 'https://', '912/', '345', '-', 'Khách chê giá', '15.000.000 đ',
    ];
    for (let round = 0; round < 400; round += 1) {
      const list = Array.from({ length: 3 + Math.floor(next() * 8) }, () =>
        Array.from({ length: 1 + Math.floor(next() * 3) }, () => pieces[Math.floor(next() * pieces.length)] as string).join(''),
      );
      const held = factsHeldBack(list);
      const sent = list
        .filter((_, i) => !held[i])
        .map((text) => factFlat(text).normalize('NFKC'))
        .filter((text) => text !== '');
      if (sent.length >= 2) {
        expect(holdsContactDetail(sent.join(' ')), JSON.stringify(list)).toBe(false);
        expect(holdsContactDetail(sent.join('')), JSON.stringify(list)).toBe(false);
      }
    }
  });
});

describe('factsHeldBack: the work is bounded (#9150)', () => {
  const filler = (count: number, size = 280): string[] => Array.from({ length: count }, (_, i) => `Việc số ${i} ${'a'.repeat(size)}`);

  it('takes a list the size of a share check (202 facts) with a split number in it in a moment', () => {
    const list = filler(202);
    list[100] = 'Gọi 09';
    list.splice(101, 0, '01', '23', '45', '67', '89');
    const started = Date.now();
    const held = factsHeldBack(list);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(held.slice(100, 106)).toEqual([true, true, true, true, true, true]);
    expect(held.filter(Boolean)).toHaveLength(6);
  });

  it('takes many split numbers, and a list with nothing in it, in a moment, and holds the facts of the numbers and no other', () => {
    const many = filler(1500, 180);
    for (let i = 0; i < 1500; i += 20) many.splice(i, 6, 'Gọi 09', '01', '23', '45', '67', '89');
    const started = Date.now();
    const held = factsHeldBack(many);
    expect(Date.now() - started).toBeLessThan(15000);
    for (let i = 0; i < 1500; i += 20) expect(held.slice(i, i + 6).every(Boolean)).toBe(true);
    expect(held.filter(Boolean)).toHaveLength(75 * 6);
    const none = Date.now();
    expect(factsHeldBack(filler(1500, 180)).some(Boolean)).toBe(false);
    expect(Date.now() - none).toBeLessThan(15000);
  });

  it('keeps the clean facts of a long list with a few numbers split over four facts or more (the work bound is not spent on the clean ones)', () => {
    const list = filler(406, 180);
    const at = [20, 90, 160, 230, 300];
    for (const start of at) list.splice(start, 6, 'Gọi 09', '01', '23', '45', '67', '89');
    const held = factsHeldBack(list);
    expect(held.filter(Boolean)).toHaveLength(at.length * 6);
    for (const start of at) expect(held.slice(start, start + 6).every(Boolean)).toBe(true);
    expect(held[0]).toBe(false);
    expect(held[list.length - 1]).toBe(false);
  });

  it('does not read a list of ordinary sentences at all: nothing there can join', () => {
    const sentences = Array.from({ length: 400 }, (_, i) => `Khách ${i} chê giá và cần giao nhanh hơn ${'x'.repeat(200)}`);
    const started = Date.now();
    expect(factsHeldBack(sentences).some(Boolean)).toBe(false);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('does not exhaust sequence work budget on clean 100x280-char or numbered multi-word stretches joined by mayJoin', () => {
    const longShortEdge = Array.from({ length: 100 }, (_, i) => `Cần kiểm tra kỹ ${'x'.repeat(250)} mục ${i % 10} làm`);
    expect(factsHeldBack(longShortEdge).some(Boolean)).toBe(false);
    const numbered = Array.from({ length: 1081 }, (_, i) => `Action item ${i + 1}`);
    expect(factsHeldBack(numbered).some(Boolean)).toBe(false);
  });
});

describe('sentInRounds, customerVoiceLines, and projectStatusLines: round-robin order, numbering, and non-cut keeps (#9150)', () => {
  const voice = (n: number, texts: string[], cut = false): CustomerVoiceMeeting => ({
    meetingId: ids(n),
    title: `Họp khách ${n}`,
    startedAt: `2026-12-${String(10 + n).padStart(2, '0')}T02:00:00.000Z`,
    facts: texts,
    hits: [],
    ...(cut ? { cut: true } : {}),
  });
  const status = (n: number, texts: string[], cut = false): ProjectStatusMeeting => ({
    meetingId: ids(n),
    title: `Họp dự án ${n}`,
    startedAt: `2026-12-${String(10 - n).padStart(2, '0')}T03:00:00.000Z`,
    facts: texts.map((text) => ({ kind: 'summary' as const, text })),
    open: [],
    openMore: 0,
    ...(cut ? { cut: true } : {}),
  });

  it('takes the facts in rounds, and takes up the next fact when one is held back', () => {
    const lists = [
      [{ text: 'a1 chê giá' }, { text: 'a2 cần giao' }, { text: 'a3 hỏi bảo hành' }],
      [{ text: 'b1 muốn thêm bộ' }, { text: 'b2 đợi thứ Sáu' }],
    ];
    expect(sentInRounds(lists, 4, 12).map(({ list, entry }) => `${list}:${entry.text}`)).toEqual([
      '0:a1 chê giá',
      '1:b1 muốn thêm bộ',
      '0:a2 cần giao',
      '1:b2 đợi thứ Sáu',
    ]);
    // The second fact of the first list and the second of the second list sit side by side in the sent order and make a number: both go, and the third fact of the first list takes the place of the second.
    const held = [
      [{ text: 'chê giá' }, { text: 'gọi 0901' }, { text: 'hỏi bảo hành' }],
      [{ text: 'muốn thêm bộ' }, { text: '234 567 nhé' }],
    ];
    expect(sentInRounds(held, 4, 12).map(({ entry }) => entry.text)).toEqual(['chê giá', 'muốn thêm bộ', 'hỏi bảo hành']);
  });

  it('numbers the lines that are left from 1 and keeps their meeting and day', () => {
    const lines = customerVoiceLines({
      meetings: [voice(1, ['Khách chê giá', 'Khách gọi 0901']), voice(2, ['234 567 nhé', 'Khách cần giao nhanh'])],
      cut: false,
      empty: false,
    });
    expect(lines.map((line) => line.n)).toEqual(lines.map((_, i) => i + 1));
    expect(lines.every((line) => line.meetingId === ids(1) || line.meetingId === ids(2))).toBe(true);
    expect(lines.map((line) => line.meeting)).toEqual(lines.map((line) => (line.meetingId === ids(1) ? 1 : 2)));
  });

  it('keeps clean prefix in leaveOutCutEdge and keeps all 12 unheld facts on a non-cut meeting', () => {
    expect(leaveOutCutEdge(['alpha', 'beta', 'gamma', 'delta'], (text) => text)).toEqual(['alpha', 'beta']);
    const ordinary = Array.from({ length: 9 }, (_, i) => `Khách ${i + 1} chê giá và cần giao nhanh`);
    const quiet = [...ordinary, 'Khách gọi 09', '01', '23'];
    expect(customerVoiceLines({ meetings: [voice(1, quiet, false)], cut: false, empty: false })).toHaveLength(12);
    expect(projectStatusLines({ projectId: ids(99), meetings: [status(1, quiet, false)], cut: false, empty: false })).toHaveLength(12);

    // Separate meetings with flattened Vietnamese sentence boundaries ('Đã chốt xong.' + 'Ai phụ trách?') must stay unglued across sentInRounds.
    const boundaryMeetings = { meetings: [voice(1, ['Đã chốt xong.']), voice(2, ['Ai phụ trách?'])], cut: false, empty: false };
    expect(customerVoiceLines(boundaryMeetings).map((line) => line.text)).toEqual(['Đã chốt xong.', 'Ai phụ trách?']);

    // Cross-meeting contact-detail removal reduces eligibleCount so routes do not falsely flip `cut` when under the 60-fact cap.
    const crossVoice = { meetings: [voice(1, ['Khách gọi 0901']), voice(2, ['234 567 nhé'])], cut: false, empty: false };
    expect(customerVoiceEligibleCount(crossVoice)).toBe(0);
    const crossStatus = { projectId: ids(99), meetings: [status(1, ['Khách gọi 0901']), status(2, ['234 567 nhé'])], cut: false, empty: false };
    expect(projectStatusEligibleCount(crossStatus)).toBe(0);

    // Huge perListMax with short lists terminates immediately without iterating empty rounds.
    expect(sentInRounds([[{ text: 'Khách chê giá' }], [{ text: 'Giao thứ Sáu' }]], 60, 1_000_000_000).map(({ entry }) => entry.text)).toEqual([
      'Khách chê giá',
      'Giao thứ Sáu',
    ]);
  });
});
