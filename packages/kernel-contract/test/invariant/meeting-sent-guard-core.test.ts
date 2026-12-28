// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for `factsHeldBack({ alsoHeld })`, `heldInSentSequence`, and `openFocusLines` neighbour guarding (#9110).
// Self-contained: imports only vitest and the code under test.
import { describe, expect, it } from 'vitest';
import { factsHeldBack } from '../../src/meeting-fact-guard.ts';
import { openFocusLines } from '../../src/meeting-open-focus.ts';
import { heldInSentSequence } from '../../src/meeting-sent-guard.ts';
import type { OpenActionItemRow } from '../../src/meetings.ts';

const TODAY = '2026-12-15';
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = (n: number, over: Partial<OpenActionItemRow> = {}): OpenActionItemRow => ({
  id: id(n),
  meetingId: id(900 + n),
  meetingTitle: `Họp số ${n}`,
  heldAt: '2026-12-01T02:00:00.000Z',
  title: `Việc số ${n}`,
  who: '',
  whoUserId: null,
  assigneeSeat: null,
  when: '',
  whenDate: null,
  overdue: false,
  assigned: false,
  taskStatus: null,
  flags: [],
  clean: false,
  links: [],
  isRecorder: false,
  ...over,
});

describe('meeting-sent-guard and open-focus neighbour invariants (#9110)', () => {
  it('factsHeldBack with alsoHeld bridges gaps around caller-held entries and respects @ / digit edges', () => {
    const gap = ['Gửi báo giá', 'Gọi 0901', 'Việc đã bị gắn cờ', '234 567', 'Chốt gói A'];
    const heldGap = factsHeldBack(gap, {}, { alsoHeld: [false, false, true, false, false] });
    expect(heldGap).toEqual([false, true, true, true, false]);

    const emailEdge = ['Gửi báo giá', 'Gửi cho lan@', 'example.com', 'Chốt gói A'];
    const heldEmail = factsHeldBack(emailEdge, {}, { alsoHeld: [false, false, true, false] });
    expect(heldEmail).toEqual([false, true, true, false]);

    const digitEdge = ['Gửi báo giá', 'Liên hệ 0901 234', '567 có cờ', 'Chốt gói A'];
    const heldDigit = factsHeldBack(digitEdge, {}, { alsoHeld: [false, false, true, false] });
    expect(heldDigit).toEqual([false, true, true, false]);
  });

  it('heldInSentSequence holds 2-, 3-, and 4+-fact split contacts and deep nested layers fail-closed', () => {
    expect(heldInSentSequence(['Chốt A', 'Gọi 0901', '234 567', 'Chốt B'])).toEqual([false, true, true, false]);
    expect(heldInSentSequence(['Chốt A', 'Gọi 09', '01', '23', '4567', 'Chốt B'])).toEqual([false, true, true, true, true, false]);
    expect(heldInSentSequence(['Chốt A', 'Mail lan', '@', 'acme', '.example', 'Chốt B'])).toEqual([false, true, true, true, true, false]);

    // Deep nested layers (17 concentric pairs, past 4 passes) fail closed via Wave 2 holdSentSequence.
    const deep = [...Array.from({ length: 17 }, () => 'Gọi 0901.'), ...Array.from({ length: 17 }, () => '234.567 nhé')];
    const deepHeld = heldInSentSequence(deep);
    expect(deepHeld).toHaveLength(34);
    expect(deepHeld.every(Boolean)).toBe(true);
  });

  it('heldInSentSequence leaves blank entries unflagged while bridging neighbours across them, preserves ordinary sentences, and fails closed on bad inputs', () => {
    expect(heldInSentSequence(['Gọi 0901', '', '   ', '\u200b', '234 567'])).toEqual([true, false, false, false, true]);
    expect(heldInSentSequence(['Đã chốt xong.', 'Ai phụ trách?'])).toEqual([false, false]);
    expect(heldInSentSequence(null as unknown as readonly string[])).toEqual([]);
    expect(heldInSentSequence(['Chốt A', null as unknown as string, 'Chốt B'])).toEqual([false, true, false]);
  });

  it('openFocusLines holds 2-, 3-, and 4+-fact splits, flagged-neighbour bridges, and cut-exposed domains without double-reading title getters', () => {
    const fourPart = openFocusLines(
      [
        row(1, { title: 'Gửi báo giá' }),
        row(2, { title: 'Gọi 09' }),
        row(3, { title: '01' }),
        row(4, { title: '23' }),
        row(5, { title: '4567' }),
        row(6, { title: 'Chốt gói A' }),
      ],
      TODAY,
    );
    expect(fourPart.map((l) => l.title)).toEqual(['Gửi báo giá', 'Chốt gói A']);

    const bridged = openFocusLines(
      [
        row(1, { title: 'Gửi báo giá' }),
        row(2, { title: 'Gọi 0901' }),
        row(3, { title: 'Việc gắn cờ', flags: ['contact_in_title'] }),
        row(4, { title: '234 567' }),
        row(5, { title: 'Chốt gói A' }),
      ],
      TODAY,
    );
    expect(bridged.map((l) => l.title)).toEqual(['Gửi báo giá', 'Chốt gói A']);

    const head = 'Khách hỏi giá ';
    const cutDomain = `${head}${'a'.repeat(300 - head.length - 1 - 'acme.com'.length)} acme.com1 rồi`;
    const cutLines = openFocusLines([row(1, { title: 'Gửi báo giá' }), row(2, { title: cutDomain }), row(3, { title: 'Chốt gói A' })], TODAY);
    expect(cutLines.map((l) => l.title)).toEqual(['Gửi báo giá', 'Chốt gói A']);

    let reads = 0;
    const stateful = Object.defineProperty({ ...row(1) }, 'title', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 'Việc sạch' : 'Gọi 0901234567';
      },
    });
    const out = openFocusLines([stateful as unknown as OpenActionItemRow], TODAY);
    expect(out.map((l) => l.title)).toEqual(['Việc sạch']);
    expect(reads).toBe(1);
  });
});
