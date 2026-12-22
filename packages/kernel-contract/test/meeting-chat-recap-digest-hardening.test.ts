// SPDX-License-Identifier: AGPL-3.0-only
// Recap and digest text hygiene (#11678): Hermes-safe cleaning, hidden contact details, UTF-16 cuts, malformed input, empty facts.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { hermesLine } from '../src/hermes-line.ts';
import { CHAT_RECAP_LINE_MAX, chatRecapLines, zChatRecapAnswer } from '../src/meeting-chat-recap.ts';
import { DIGEST_LINES_MAX, digestLines, type DigestFacts } from '../src/meeting-digest.ts';

const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';
const item = (title: string, over: Record<string, unknown> = {}) => ({ id: M1, title, who: '', whoUserId: null, assigneeSeat: null, when: '', whenDate: null, assigned: false, taskStatus: null, due: null, ...over });
const facts = (decisions: unknown, items: unknown, over: Record<string, unknown> = {}) =>
  ({ days: 7, cut: false, empty: false, meetings: [{ meetingId: M1, title: 'Giao ban', startedAt: '2026-11-17T02:00:00.000Z', decisions, items, ...over }] }) as unknown as DigestFacts;

describe('source files stay Hermes-safe', () => {
  it.each(['hermes-line', 'meeting-chat-recap', 'meeting-digest'])('%s has no property class or lookbehind', (name) => {
    const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
    expect(source).not.toMatch(/\\[pP]\{|\(\?<[=!]/);
  });
});

describe('hermesLine', () => {
  it('drops invisible characters, spaces out line breaks and writes NFC', () => {
    expect(hermesLine(' a\u200bb\u00ad\u034f\u3164\ufe0f\u{e0041}\ud800c\r\n\u2028 d\u0000 ')).toBe('abc d');
    expect(hermesLine('e\u0301')).toBe('\u00e9');
    expect(hermesLine(7)).toBe('');
    // The digest rule matches the mobile card: no NFC, fillers and selectors kept.
    expect(hermesLine('a\u200bb e\u0301\u3164 \u2764\ufe0f', 'space')).toBe('a b e\u0301\u3164 \u2764\ufe0f');
  });
});

describe('chatRecapLines', () => {
  it.each(['090\u200b123\u200b4567', '090\u0000123\u00004567', '090\u3164123\u31644567', '０９０１２３４５６７'])('leaves out a hidden phone number %j', (phone) => {
    expect(chatRecapLines({ decisions: [`Gọi ${phone} để chốt.`], items: [] }, false)).toEqual({ lines: [], total: 0 });
    expect(chatRecapLines({ decisions: [], items: [{ id: M1, title: 'Gửi báo giá', who: phone, when: '' }] }, false).total).toBe(0);
  });

  it('cuts astral text to the schema length without splitting a pair', () => {
    const built = chatRecapLines({ decisions: ['😀'.repeat(300)], items: [{ id: M1, title: `a${'😀'.repeat(300)}`, who: '', when: '' }] }, false);
    for (const line of built.lines) {
      expect(line.length).toBeLessThanOrEqual(CHAT_RECAP_LINE_MAX);
      expect(line).toBe(Array.from(line).filter((c) => !/^[\ud800-\udfff]$/.test(c)).join(''));
    }
    expect(() => zChatRecapAnswer.parse({ state: 'fallback', errorCode: null, ...built, dropped: 0 })).not.toThrow();
  });

  it('gives an empty recap for malformed input', () => {
    for (const bad of [null, undefined, 3, {}, { decisions: 'x', items: {} }, { decisions: [null, 4], items: [null, 'x', { title: 5 }] }]) {
      expect(chatRecapLines(bad as never, false)).toEqual({ lines: [], total: 0 });
    }
  });
});

describe('digestLines', () => {
  it('cleans each fact, keeps the number of a blank one so the cards agree, and skips a row that is no record', () => {
    const lines = digestLines(facts(['\u200b', 'Chốt\u200b giá', 4], [null, item('Gửi báo giá')]));
    expect(lines.map((l) => [l.n, l.text])).toEqual([
      [1, ''],
      [2, 'Chốt giá'],
      [3, ''],
      [4, 'Gửi báo giá (not given to anyone yet)'],
    ]);
  });

  it('writes an unknown or prototype status as plain text and no day for a bad date', () => {
    const [line] = digestLines(facts([], [item('Việc', { taskStatus: 'constructor', due: 'not a date' })]));
    expect(line?.text).toBe('Việc (not given to anyone yet; status: constructor)');
  });

  it('keeps the space at the cut, as the mobile card does', () => {
    expect(digestLines(facts([`${'a'.repeat(299)} b`], []))[0]?.text).toBe(`${'a'.repeat(299)} `);
  });

  it('survives malformed facts and stops at the cap', () => {
    for (const bad of [null, {}, { meetings: 'x' }, { meetings: [null, 3, { meetingId: 1 }] }]) expect(digestLines(bad as never)).toEqual([]);
    expect(digestLines(facts(Array.from({ length: 500 }, (_, i) => `Quyết định ${i}`), []))).toHaveLength(DIGEST_LINES_MAX);
  });
});
