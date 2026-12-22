// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of the payment-promise detector and verifier (#11560): engine-safe regexes, hidden characters, calendar dates, day bounds and malformed input.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PAY_PROMISE_CITED_LINE_MAX,
  detectPayPromise,
  extractDatesFromPayLine,
  hasPositiveDecimalAmount,
  isPayPromiseLine,
  verifyPayPromiseProposal,
  zPayPromiseFacts,
  zPayPromiseParty,
  zPayPromiseProposal,
  type PayPromiseLineInput,
  type PayPromiseProposal,
} from '../src/index.ts';

const ID = '0197a3c0-1111-7000-8000-000000000001';
const OPTS = { meetingDay: '2026-12-03', today: '2026-12-03' };
const PROMISE = 'Khách hẹn thanh toán vào 15/12/2026';

const decision = (text: string, sourceIndex = 0): PayPromiseLineInput => ({ sourceKind: 'decision', sourceIndex, itemId: null, text });
const detectText = (text: string) => detectPayPromise([decision(text)], OPTS);

describe('engine-safe source', () => {
  it('holds no Unicode property escape and no lookbehind', () => {
    const source = readFileSync(new URL('../src/meeting-pay-promise.ts', import.meta.url), 'utf8');
    for (const token of ['\\p{', '\\P{', '(?<=', '(?<!']) expect(source.includes(token)).toBe(false);
  });

  it('keeps a date inside a longer number, code or path out, as the lookbehind did', () => {
    for (const text of ['Thanh toán INV-2026-12-15', 'Thanh toán 12026-12-15', 'Thanh toán a/2026-12-15', 'Thanh toán 2026-12-15-01', 'Thanh toán 115/12/2026', 'Thanh toán 1/15/12/2026']) {
      expect(extractDatesFromPayLine(text, '2026-12-03')).toEqual({ dates: [], invalid: false });
    }
    expect(extractDatesFromPayLine('(2026-12-15)', '2026-12-03').dates).toEqual(['2026-12-15']);
    expect(extractDatesFromPayLine('15/12/2026', '2026-12-03').dates).toEqual(['2026-12-15']);
    expect(extractDatesFromPayLine('hạn-15/12/2026', '2026-12-03').dates).toEqual(['2026-12-15']);
  });

  it('reads words between typographic marks and never inside a longer word', () => {
    expect(isPayPromiseLine('“Thanh toán” 15/12/2026')).toBe(true);
    expect(isPayPromiseLine('✅thanh toán💰15/12/2026')).toBe(true);
    expect(isPayPromiseLine(PROMISE.normalize('NFD'))).toBe(true);
    expect(isPayPromiseLine('payд 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('repay² 15/12/2026')).toBe(false);
  });
});

describe('hidden characters', () => {
  const HIDDEN = [
    '\u00AD', '\u034F', '\u061C', '\u115F', '\u1160', '\u180B', '\u180E', '\u200B', '\u200D', '\u202E', '\u2060', '\u2066', '\u2800', '\u3164',
    '\uFE00', '\uFE0F', '\uFEFF', '\uFFA0', '\uFFF9', '\uFFFB', '\u{E0041}', '\u{E0100}', '\u{E01EF}', '\uD800', '\uDC00',
  ];

  it('cannot split a negation or an internal reminder, nor stand in for its space', () => {
    for (const h of HIDDEN) {
      for (const text of [
        `kh${h}ông thanh toán 15/12/2026`,
        `không${h}thanh toán, hẹn chuyển khoản 15/12/2026`,
        `nhắc${h} khách thanh toán 15/12/2026`,
        `nh${h}ắc khách thanh toán 15/12/2026`,
        `Customer will n${h}ot pay by 15/12/2026`,
      ]) {
        expect(isPayPromiseLine(text)).toBe(false);
        expect(detectText(text)).toBeNull();
      }
    }
  });

  it('reads a control character as a space, and refuses a negation it splits', () => {
    for (const c of ['\n', '\t', '\u0085', '\u2028', '\u2029']) {
      expect(isPayPromiseLine(`Khách không${c}thanh toán 15/12/2026`)).toBe(false);
      expect(detectText(`Khách hẹn${c}thanh toán vào 15/12/2026`)?.citedLine).toBe(PROMISE);
    }
    expect(isPayPromiseLine('Khách kh\u0000ông thanh toán 15/12/2026')).toBe(false);
  });

  it('reads through every combining mark and format character of Unicode', () => {
    const passed: string[] = [];
    for (let code = 0x80; code < 0x110000; code += 1) {
      const ch = String.fromCodePoint(code);
      if (/[\p{M}\p{Cf}]/u.test(ch) && isPayPromiseLine(`Khách kh${ch}ông thanh toán 15/12/2026`)) passed.push(code.toString(16));
    }
    expect(passed).toEqual([]);
  });

  it('covers the drafted "when" words of an action item', () => {
    const item = (whenDrafted: string): PayPromiseLineInput => ({ sourceKind: 'action_item', sourceIndex: null, itemId: ID, text: 'Khách chuyển khoản', whenDrafted });
    expect(detectPayPromise([item('15/12\u200B/2026')], OPTS)?.citedLine).toBe('Khách chuyển khoản (15/12/2026)');
    expect(detectPayPromise([item('kh\u200Bông trả 15/12/2026')], OPTS)).toBeNull();
    expect(detectPayPromise([item('không\u200Btrả 15/12/2026')], OPTS)).toBeNull();
  });

  it('leaves a genuine promise whole and composes marks a hidden character held apart', () => {
    for (const h of HIDDEN) {
      const lines = [decision(`Khách hẹn tha${h}nh toa${h}\u0301n vào 15/1${h}2/2026`)];
      const found = detectPayPromise(lines, OPTS);
      expect(found).toEqual({ promisedOn: '2026-12-15', citedLine: PROMISE, sourceKind: 'decision', sourceIndex: 0, itemId: null });
      expect(verifyPayPromiseProposal(found as PayPromiseProposal, lines, OPTS)).toBe(true);
    }
  });
});

describe('calendar dates and day bounds', () => {
  const lines = [decision(PROMISE)];
  const proposal: PayPromiseProposal = { promisedOn: '2026-12-15', citedLine: PROMISE, sourceKind: 'decision', sourceIndex: 0, itemId: null };
  const IMPOSSIBLE = ['2026-02-31', '2026-13-01', '2026-00-10', '2026-04-31', '2027-02-29', '2100-02-29', '0000-01-01', '2026-12-00', '2026-1-1', ''];

  it('refuses an impossible day in every schema and option', () => {
    const facts = { meetingDay: '2026-12-03', today: '2026-12-03', maxDay: '2028-12-02', language: 'vi', overdueInvoiceCount: 0, lines: [], parties: [] };
    expect(zPayPromiseFacts.safeParse(facts).success).toBe(true);
    expect(zPayPromiseParty.safeParse({ partyId: ID, name: 'A', pausedUntil: '2028-02-29' }).success).toBe(true);
    for (const day of IMPOSSIBLE) {
      expect(zPayPromiseParty.safeParse({ partyId: ID, name: 'A', pausedUntil: day }).success).toBe(false);
      expect(zPayPromiseProposal.safeParse({ ...proposal, promisedOn: day }).success).toBe(false);
      for (const key of ['meetingDay', 'today', 'maxDay']) {
        expect(zPayPromiseFacts.safeParse({ ...facts, [key]: day }).success).toBe(false);
        expect(detectPayPromise(lines, { ...OPTS, [key]: day })).toBeNull();
        expect(verifyPayPromiseProposal(proposal, lines, { ...OPTS, [key]: day })).toBe(false);
      }
      expect(extractDatesFromPayLine(PROMISE, day)).toEqual({ dates: [], invalid: true });
    }
    expect(detectText('Khách hẹn thanh toán 2026-02-31')).toBeNull();
    expect(detectText('Khách hẹn thanh toán 2026-13-01')).toBeNull();
  });

  it('refuses a maxDays that is not a whole number of days and never looks past the pause bound', () => {
    for (const maxDays of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 1.5]) {
      expect(detectPayPromise(lines, { ...OPTS, maxDays })).toBeNull();
      expect(verifyPayPromiseProposal(proposal, lines, { ...OPTS, maxDays })).toBe(false);
    }
    expect(detectPayPromise(lines, { ...OPTS, maxDays: 11 })).toBeNull();
    expect(detectPayPromise(lines, { ...OPTS, maxDays: 12 })).toEqual(proposal);
    expect(detectPayPromise(lines, { ...OPTS, maxDays: Number.MAX_SAFE_INTEGER })).toEqual(proposal);
    expect(detectPayPromise([decision('Khách hẹn thanh toán 01/01/2030')], { ...OPTS, maxDays: Number.MAX_SAFE_INTEGER })).toBeNull();
  });
});

describe('malformed input', () => {
  const lines = [decision(PROMISE)];
  const proposal = detectPayPromise(lines, OPTS) as PayPromiseProposal;
  const throwing = <T extends object>(base: T, key: keyof T): T =>
    Object.defineProperty({ ...base }, key, {
      enumerable: true,
      get: () => {
        throw new Error('getter');
      },
    });
  const revoked = (target: object): object => {
    const { proxy, revoke } = Proxy.revocable(target, {});
    revoke();
    return proxy;
  };

  it('fails closed on values that are not strings', () => {
    const values: unknown[] = [null, undefined, 1, {}, [], revoked({})];
    for (const value of values) {
      expect(hasPositiveDecimalAmount(value as string)).toBe(false);
      expect(isPayPromiseLine(value as string)).toBe(false);
      expect(extractDatesFromPayLine(value as string, '2026-12-03')).toEqual({ dates: [], invalid: true });
      expect(extractDatesFromPayLine(PROMISE, value as string)).toEqual({ dates: [], invalid: true });
    }
  });

  it('fails closed on malformed lines, options and proposals', () => {
    const good = decision(PROMISE);
    const badLines: unknown[] = [
      null, undefined, 'x', {}, revoked([]), [null], [good, undefined], [{ ...good, text: 1 }], [{ ...good, sourceKind: 'note' }], [{ ...good, sourceIndex: -1 }],
      [throwing(good, 'text')], [good, throwing(good, 'sourceKind')], [revoked(good)],
    ];
    for (const bad of badLines) expect(detectPayPromise(bad as PayPromiseLineInput[], OPTS)).toBeNull();
    for (const bad of [null, {}, [null], revoked([]), [good, throwing(good, 'text')]]) {
      expect(verifyPayPromiseProposal(proposal, bad as PayPromiseLineInput[], OPTS)).toBe(false);
    }
    for (const bad of [null, undefined, {}, throwing(OPTS, 'today'), revoked(OPTS)]) {
      expect(detectPayPromise(lines, bad as typeof OPTS)).toBeNull();
      expect(verifyPayPromiseProposal(proposal, lines, bad as typeof OPTS)).toBe(false);
    }
    for (const bad of [null, undefined, {}, throwing(proposal, 'citedLine'), revoked(proposal)]) {
      expect(verifyPayPromiseProposal(bad as PayPromiseProposal, lines, OPTS)).toBe(false);
    }
  });

  it('reads a line once, so its text cannot change between the check and the use', () => {
    let reads = 0;
    const shifting = Object.defineProperty({ ...decision('') }, 'text', {
      enumerable: true,
      get: () => (reads++ === 0 ? PROMISE : 'Khách không thanh toán 20/12/2026'),
    });
    expect(detectPayPromise([shifting], OPTS)?.citedLine).toBe(PROMISE);
    expect(reads).toBe(1);
  });

  it('refuses an oversized text or list instead of cutting it', () => {
    expect(hasPositiveDecimalAmount('1'.repeat(100_000))).toBe(false);
    expect(isPayPromiseLine(`${PROMISE} ${'a'.repeat(100_000)}`)).toBe(false);
    expect(extractDatesFromPayLine(`${PROMISE} ${'1/'.repeat(100_000)}`, '2026-12-03')).toEqual({ dates: [], invalid: true });
    const filler = Array.from({ length: 350 }, (_, i) => decision('Chốt mẫu thiết kế', i));
    expect(detectPayPromise([...filler, decision(PROMISE, 350)], OPTS)?.sourceIndex).toBe(350);
    const long = Array.from({ length: 5_000 }, (_, i) => decision(PROMISE, i));
    expect(detectPayPromise(long, OPTS)).toBeNull();
    expect(verifyPayPromiseProposal(proposal, long, OPTS)).toBe(false);
  });

  it('never proposes a cited line the proposal schema refuses', () => {
    const text = `${PROMISE} ${'💰'.repeat(290)}`;
    expect(Array.from(text).length).toBeLessThan(PAY_PROMISE_CITED_LINE_MAX);
    expect(text.length).toBeGreaterThan(PAY_PROMISE_CITED_LINE_MAX);
    expect(detectText(text)).toBeNull();
  });
});
