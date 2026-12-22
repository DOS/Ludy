// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regressions for meeting-chat.ts (#11507):
// runtime/getter/Proxy safety and unknown-lang fallback, real Gregorian calendar date validation and dayText guards,
// full 500-char CHAT_LINK_MAX budget parity and control/BiDi/invisible link sanitization,
// combining-mark and whitespace-safe cut(), channel label Unicode hygiene, and Hermes regex safety.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CHAT_LABEL_MAX,
  CHAT_LINK_MAX,
  CHAT_MESSAGE_MAX_CHARS,
  RESULT_SUMMARY_MAX,
  buildChatMessage,
  chatItemLine,
  chatMessageCanonical,
  chatMessageLabels,
  chatMessageText,
  chatMessageTooLong,
  zChatBody,
  zChatChannelSave,
  zChatChannelSaveCall,
  zChatMessage,
  zChatPostCommand,
  type ChatFacts,
  type ChatMessage,
} from '../src/index.ts';

const VALID_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const VALID_FACTS_KEY = 'a'.repeat(64);
const BASE_FACTS: ChatFacts = {
  summary: 'Chốt kế hoạch tuần này.',
  decisions: ['Giữ giá cũ'],
  items: [{ title: 'Gửi báo giá', who: 'An', when: 'thứ sáu' }],
};

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeThrowingGetter(prop: string): Record<string, unknown> {
  return Object.defineProperty({}, prop, {
    enumerable: true,
    get() {
      throw new Error(`boom:${prop}`);
    },
  });
}

function makeThrowingProxy(): Record<string, unknown> {
  return new Proxy(
    {},
    {
      get() {
        throw new TypeError('hostile proxy trap');
      },
    },
  );
}

function makeRevokedProxy(): Record<string, unknown> {
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  return revocable.proxy;
}

describe('runtime, getter, Proxy, and lang fallback safety (#11507)', () => {
  it('guards buildChatMessage against null, non-objects, non-arrays, non-strings, throwing getters, and revoked proxies', () => {
    const badInputs: readonly unknown[] = [null, undefined, 42, 'bad', true, [], Symbol('in'), makeThrowingProxy(), makeRevokedProxy()];
    for (const bad of badInputs) {
      const built = buildChatMessage(bad as Parameters<typeof buildChatMessage>[0]);
      expect(built).toEqual({ v: 1, lang: 'vi', title: '-', day: '', summary: '', decisions: [], items: [] });
    }

    const throwingArray = Object.defineProperty(['ok', 'Giữ mục sau'], 0, {
      enumerable: true,
      get() {
        throw new Error('boom:elem0');
      },
    });
    const throwingItem = Object.defineProperties(
      { title: 'Giữ nguyên' },
      {
        who: {
          enumerable: true,
          get() {
            throw new Error('boom:who');
          },
        },
        when: {
          enumerable: true,
          get() {
            throw new Error('boom:when');
          },
        },
      },
    );

    const mixed = buildChatMessage({
      lang: '__proto__' as unknown as 'vi',
      title: 123 as unknown as string,
      day: '2026-11-13',
      facts: {
        summary: null as unknown as string,
        decisions: [null, 42, '   ', 'Chốt báo giá', undefined] as unknown as string[],
        items: [null, 'bad', { title: '', who: 'An', when: 'mai' }, throwingItem, makeThrowingGetter('title'), makeRevokedProxy()] as unknown as ChatFacts['items'],
      },
    });
    expect(mixed).toEqual({
      v: 1,
      lang: 'vi',
      title: '-',
      day: '2026-11-13',
      summary: '',
      decisions: ['Chốt báo giá'],
      items: [{ title: 'Giữ nguyên', who: '', when: '' }],
    });

    const withThrowingArrays = buildChatMessage({
      lang: 'en',
      title: 'Sync',
      day: '2026-11-13',
      facts: {
        summary: 'Summary',
        decisions: throwingArray as unknown as string[],
        items: makeRevokedProxy() as unknown as ChatFacts['items'],
      },
    });
    expect(withThrowingArrays).toEqual({
      v: 1,
      lang: 'en',
      title: 'Sync',
      day: '2026-11-13',
      summary: 'Summary',
      decisions: ['Giữ mục sau'],
      items: [],
    });

    // Huge sparse array stays bounded by MAX_ARRAY_SCAN without hanging.
    const sparse: string[] = [];
    sparse.length = 1_000_000;
    sparse[0] = 'First decision';
    const sparseBuilt = buildChatMessage({
      lang: 'en',
      title: 'Sparse',
      day: '2026-11-13',
      facts: { summary: '', decisions: sparse, items: [] },
    });
    expect(sparseBuilt.decisions).toEqual(['First decision']);
  });

  it('falls back safely to vi in chatMessageLabels for unknown, nullish, and prototype-key lang values', () => {
    const viLabels = chatMessageLabels('vi');
    const enLabels = chatMessageLabels('en');
    expect(viLabels.summary).toBe('Tóm tắt');
    expect(enLabels.summary).toBe('Summary');

    const badLangs: readonly unknown[] = ['fr', '', 'VI', 'EN', '__proto__', 'constructor', 'toString', null, undefined, 123, {}];
    for (const bad of badLangs) {
      expect(chatMessageLabels(bad as 'vi')).toEqual(viLabels);
    }
  });

  it('guards chatItemLine against null, non-objects, non-string fields, throwing getters, and revoked proxies', () => {
    expect(chatItemLine({ title: 'Gửi hợp đồng', who: 'An', when: 'thứ sáu' })).toBe('Gửi hợp đồng (An, thứ sáu)');
    expect(chatItemLine({ title: 'Đặt phòng', who: '', when: '' })).toBe('Đặt phòng');

    for (const bad of [null, undefined, 42, 'str', [], {}, { title: '', who: 'An', when: 'mai' }, makeThrowingGetter('title'), makeThrowingProxy(), makeRevokedProxy()]) {
      expect(chatItemLine(bad as ChatMessage['items'][number])).toBe('');
    }
    expect(chatItemLine({ title: 'Gửi mẫu', who: 123 as unknown as string, when: null as unknown as string })).toBe('Gửi mẫu');
  });

  it('guards chatMessageText, chatMessageTooLong, and chatMessageCanonical against hostile inputs and unknown lang', () => {
    const badMessages: readonly unknown[] = [null, undefined, 42, 'bad', [], {}, makeThrowingGetter('lang'), makeThrowingProxy(), makeRevokedProxy()];
    for (const bad of badMessages) {
      expect(chatMessageText(bad as ChatMessage, null)).toBe('');
      expect(chatMessageTooLong(bad as ChatMessage)).toBe(false);
      const canonical = chatMessageCanonical(bad as ChatMessage);
      expect(() => JSON.parse(canonical)).not.toThrow();
      expect(canonical).toBe('[1,"vi","","","",[],[]]');
    }

    const unknownLangMsg = {
      v: 1,
      lang: 'constructor' as unknown as 'vi',
      title: 'Họp tuần',
      day: '2026-11-13',
      summary: 'Nội dung',
      decisions: ['Chốt', null, 99] as unknown as string[],
      items: [null, { title: 'Làm ngay', who: 'An', when: null }, makeThrowingProxy()] as unknown as ChatMessage['items'],
    } as ChatMessage;
    const text = chatMessageText(unknownLangMsg, 'https://app.test/acme/meetings/1');
    expect(text).toContain('13/11/2026');
    expect(text).toContain('Tóm tắt');
    expect(text).toContain('Quyết định');
    expect(text).toContain('• Chốt');
    expect(text).toContain('Việc cần làm');
    expect(text).toContain('• Làm ngay (An)');
    expect(text).toContain('Xem cuộc họp: https://app.test/acme/meetings/1');

    const nonArrayFields = {
      v: 1,
      lang: 'en',
      title: 'Weekly',
      day: '2026-11-13',
      summary: 'Notes',
      decisions: 'not-an-array',
      items: 123,
    } as unknown as ChatMessage;
    expect(chatMessageText(nonArrayFields, null)).toBe('Weekly\n2026-11-13\n\nSummary\nNotes');
    expect(chatMessageCanonical(nonArrayFields)).toBe(JSON.stringify([1, 'en', 'Weekly', '2026-11-13', 'Notes', [], []]));

    // Array elements inside items are skipped consistently across text and canonical serialization.
    const arrayElementItems = {
      v: 1,
      lang: 'en',
      title: 'Weekly',
      day: '2026-11-13',
      summary: '',
      decisions: [],
      items: [['nested'], { title: 'Follow up', who: 'An', when: '' }],
    } as unknown as ChatMessage;
    expect(chatMessageText(arrayElementItems, null)).toBe('Weekly\n2026-11-13\n\nAction items\n• Follow up (An)');
    expect(chatMessageCanonical(arrayElementItems)).toBe(JSON.stringify([1, 'en', 'Weekly', '2026-11-13', '', [], [['Follow up', 'An', '']]]));
  });
});

describe('real Gregorian calendar date validation and dayText guards (#11507)', () => {
  it('enforces real Gregorian dates including leap years in zChatMessage and zChatBody', () => {
    const validDays = ['2024-02-29', '2000-02-29', '2026-11-13', '2026-04-30', '2026-12-31', '0001-01-01'];
    for (const day of validDays) {
      const msg = buildChatMessage({ lang: 'vi', title: 'Họp', day, facts: BASE_FACTS });
      expect(zChatMessage.safeParse(msg).success).toBe(true);
      expect(zChatBody.safeParse({ ...msg, link: null }).success).toBe(true);
    }

    const invalidDays = ['2026-02-31', '2026-02-29', '1900-02-29', '2026-04-31', '2026-13-99', '2026-00-10', '2026-01-00', '0000-01-01', '2026-11-13\n', '', 'not-a-date'];
    for (const day of invalidDays) {
      const raw = { v: 1, lang: 'vi', title: 'Họp', day, summary: '', decisions: [], items: [] };
      expect(zChatMessage.safeParse(raw).success).toBe(false);
      expect(zChatBody.safeParse({ ...raw, link: null }).success).toBe(false);
    }
  });

  it('prevents buildChatMessage and chatMessageText from producing // or garbled output on malformed dates', () => {
    const malformedDays: readonly unknown[] = ['', '2026-02-31', '2026-13-99', '2026-02-29', 'bad-date', '2026-11-13\nInjected', null, undefined, 20261113];
    for (const badDay of malformedDays) {
      const built = buildChatMessage({ lang: 'vi', title: 'Họp tuần', day: badDay as string, facts: { summary: 'Tóm tắt', decisions: [], items: [] } });
      expect(built.day).toBe('');
      expect(zChatMessage.safeParse(built).success).toBe(false);

      for (const lang of ['vi', 'en'] as const) {
        const rendered = chatMessageText({ ...built, lang, day: badDay as string }, null);
        expect(rendered).not.toContain('//');
        expect(rendered).not.toContain('31/02');
        expect(rendered).not.toContain('99/13');
        expect(rendered).not.toContain('Injected');
        expect(rendered.split('\n')[0]).toBe('Họp tuần');
      }
    }
  });
});

describe('link budget parity (CHAT_LINK_MAX = 500) and link sanitization (#11507)', () => {
  it('accounts for the full 500-char CHAT_LINK_MAX cap in chatMessageTooLong', () => {
    expect(CHAT_LINK_MAX).toBe(500);

    // Mirrors long in apps/kernel/test/meeting-chat-message.test.ts (must remain false).
    const long = buildChatMessage({
      lang: 'vi',
      title: 'x'.repeat(500),
      day: '2026-11-13',
      facts: { summary: 'y'.repeat(RESULT_SUMMARY_MAX + 5000), decisions: [], items: [] },
    });
    expect(chatMessageTooLong(long)).toBe(false);

    // Build a message whose length with a 300-char link would be <= 12,000, but with a 500-char link is > 12,000.
    // Header + summary: 'Họp\n13/11/2026\n\nTóm tắt\n' (24) + summary (8000) = 8024.
    // Decisions header '\n\nQuyết định' (12). Add 7 decisions of 500 chars each: 7 * ('\n• ' (3) + 500) = 3521.
    // Total without link: 8024 + 12 + 3521 = 11557.
    // With 300-char link: 11557 + 16 + 300 = 11873 <= 12000 (old buggy cap missed this!).
    // With 500-char link: 11557 + 16 + 500 = 12073 > 12000 (must be tooLong = true).
    const nearLimit = buildChatMessage({
      lang: 'vi',
      title: 'Họp',
      day: '2026-11-13',
      facts: {
        summary: 'y'.repeat(RESULT_SUMMARY_MAX),
        decisions: Array.from({ length: 7 }, () => 'z'.repeat(500)),
        items: [],
      },
    });
    const baseLen = Array.from(chatMessageText(nearLimit, null)).length;
    expect(baseLen + 16 + 300).toBeLessThanOrEqual(CHAT_MESSAGE_MAX_CHARS);
    expect(baseLen + 16 + CHAT_LINK_MAX).toBeGreaterThan(CHAT_MESSAGE_MAX_CHARS);
    expect(chatMessageTooLong(nearLimit)).toBe(true);

    // Exact boundary check: 12,000 total fits, 12,001 overflows.
    const exactSummaryLen = RESULT_SUMMARY_MAX - (baseLen + 16 + CHAT_LINK_MAX - CHAT_MESSAGE_MAX_CHARS);
    const fitsExactly = buildChatMessage({
      lang: 'vi',
      title: 'Họp',
      day: '2026-11-13',
      facts: {
        summary: 'y'.repeat(exactSummaryLen),
        decisions: Array.from({ length: 7 }, () => 'z'.repeat(500)),
        items: [],
      },
    });
    expect(Array.from(chatMessageText(fitsExactly, `https://${'a'.repeat(CHAT_LINK_MAX - 8)}`)).length).toBe(CHAT_MESSAGE_MAX_CHARS);
    expect(chatMessageTooLong(fitsExactly)).toBe(false);

    const overflowsByOne = buildChatMessage({
      lang: 'vi',
      title: 'Họp',
      day: '2026-11-13',
      facts: {
        summary: 'y'.repeat(exactSummaryLen + 1),
        decisions: Array.from({ length: 7 }, () => 'z'.repeat(500)),
        items: [],
      },
    });
    expect(chatMessageTooLong(overflowsByOne)).toBe(true);
  });

  it('rejects control, BiDi, invisible, variation, and lone-surrogate chars in zChatPostCommand.link and zChatBody.link', () => {
    const baseMsg = buildChatMessage({ lang: 'vi', title: 'Họp', day: '2026-11-13', facts: BASE_FACTS });
    const postOf = (link: string | null) => ({ meetingId: VALID_ID, channelId: VALID_ID, factsKey: VALID_FACTS_KEY, confirmRepeat: false, link });
    const bodyOf = (link: string | null) => ({ ...baseMsg, link });

    for (const okLink of [null, 'https://app.ludy.vn/acme/meetings/1', `https://${'a'.repeat(CHAT_LINK_MAX - 8)}`]) {
      expect(zChatPostCommand.safeParse(postOf(okLink)).success).toBe(true);
      expect(zChatBody.safeParse(bodyOf(okLink)).success).toBe(true);
    }

    const badLinks = [
      `https://${'a'.repeat(CHAT_LINK_MAX - 7)}`,
      'http://app.ludy.vn/acme/meetings/1',
      'https://app.ludy.vn/acme/meetings/1\u0000',
      'https://app.ludy.vn/acme/meetings/1\u0007',
      'https://app.ludy.vn/acme/meetings/1\u001b',
      'https://app.ludy.vn/acme/meetings/1\u001f',
      'https://app.ludy.vn/acme/meetings/1\u007f',
      'https://app.ludy.vn/acme/meetings/1\u0085',
      'https://app.ludy.vn/acme/meetings/1\nInjected',
      'https://app.ludy.vn/acme/meetings/1\r\nInjected',
      'https://app.ludy.vn/acme/meetings/1\u202e',
      'https://app.ludy.vn/acme/meetings/1\u2066',
      'https://app.ludy.vn/acme/meetings/1\u200b',
      'https://app.ludy.vn/acme/meetings/1\u200f',
      'https://app.ludy.vn/acme/meetings/1\u061c',
      'https://app.ludy.vn/acme/meetings/1\ufeff',
      'https://app.ludy.vn/acme/meetings/1\u034f',
      'https://app.ludy.vn/acme/meetings/1\u00ad',
      'https://app.ludy.vn/acme/meetings/1\u{e0001}',
      'https://app.ludy.vn/acme/meetings/1\ufe0f',
      'https://app.ludy.vn/acme/meetings/1\ud800',
      'https://app.ludy.vn/acme/meetings/1\udc00',
    ];
    for (const badLink of badLinks) {
      expect(zChatPostCommand.safeParse(postOf(badLink)).success).toBe(false);
      expect(zChatBody.safeParse(bodyOf(badLink)).success).toBe(false);
    }
  });

  it('sanitizes control, BiDi, invisible, and lone-surrogate chars from link in chatMessageText', () => {
    const msg = buildChatMessage({ lang: 'vi', title: 'Họp', day: '2026-11-13', facts: { summary: '', decisions: [], items: [] } });
    const dirtyLink = '  https://app.test/acme/meetings/1\u0000\u0007\u001f\u007f\u202e\u2066\u200b\ufeff\u034f\udc00\ud800  ';
    const rendered = chatMessageText(msg, dirtyLink);
    expect(rendered).toBe('Họp\n13/11/2026\n\nXem cuộc họp: https://app.test/acme/meetings/1');
    expect(hasLoneSurrogate(rendered)).toBe(false);

    // Control/invisible/whitespace-only links are omitted completely.
    for (const blankLink of [null, '', '   ', '\u200b\u202e\u0007\n\r\t\u007f\ud800']) {
      expect(chatMessageText(msg, blankLink)).toBe('Họp\n13/11/2026');
    }

    // Non-string link fails closed without throwing.
    expect(chatMessageText(msg, 123 as unknown as string)).toBe('Họp\n13/11/2026');
  });
});

describe('combining-mark and whitespace-safe cut() and channel label hygiene (#11507)', () => {
  it('trims trailing whitespace and backs off split combining-mark clusters without breaking surrogate pairs', () => {
    // Trailing whitespace exposed by slicing at 200 (after followupClean collapses internal whitespace to one space).
    const trailingSpace = buildChatMessage({
      lang: 'vi',
      title: `${'a'.repeat(199)} extra`,
      day: '2026-11-13',
      facts: { summary: '', decisions: [], items: [] },
    });
    expect(trailingSpace.title).toBe('a'.repeat(199));

    // Split combining-mark cluster at boundary across all explicit Hermes-safe Unicode ranges.
    const marks = ['\u0301', '\u1ab0', '\u1dc0', '\u20d0', '\ufe20'];
    for (const mark of marks) {
      const single = buildChatMessage({
        lang: 'vi',
        title: `${'a'.repeat(199)}x${mark}tail`,
        day: '2026-11-13',
        facts: { summary: '', decisions: [], items: [] },
      });
      expect(single.title).toBe('a'.repeat(199));

      const multi = buildChatMessage({
        lang: 'vi',
        title: `${'a'.repeat(198)}x${mark}\u0323tail`,
        day: '2026-11-13',
        facts: { summary: '', decisions: [], items: [] },
      });
      expect(multi.title).toBe('a'.repeat(198));
    }

    // Surrogate pair + combining mark at boundary never produces a lone surrogate.
    const emojiCombining = buildChatMessage({
      lang: 'vi',
      title: `${'a'.repeat(199)}😀\u0301tail`,
      day: '2026-11-13',
      facts: { summary: '', decisions: [], items: [] },
    });
    expect(emojiCombining.title).toBe('a'.repeat(199));
    expect(hasLoneSurrogate(emojiCombining.title)).toBe(false);

    // Pure surrogate pairs still slice cleanly to 200 code points and validate under zChatMessage.
    const emojiOnly = buildChatMessage({
      lang: 'vi',
      title: '😀'.repeat(250),
      day: '2026-11-13',
      facts: { summary: '', decisions: [], items: [] },
    });
    expect(emojiOnly.title).toBe('😀'.repeat(200));
    expect(hasLoneSurrogate(emojiOnly.title)).toBe(false);
    expect(zChatMessage.safeParse(emojiOnly).success).toBe(true);
    expect(zChatMessage.safeParse({ ...emojiOnly, title: '😀'.repeat(201) }).success).toBe(false);

    // Adversarial all-combining-mark title falls back to '-'.
    const allCombining = buildChatMessage({
      lang: 'vi',
      title: '\u0301'.repeat(250),
      day: '2026-11-13',
      facts: { summary: '', decisions: [], items: [] },
    });
    expect(allCombining.title).toBe('-');
  });

  it('rejects invisible-only, BiDi-override, control/newline-bearing, and lone-surrogate channel labels', () => {
    const callOf = (label: string) => ({
      kind: 'slack' as const,
      label,
      url: 'https://hooks.slack.com/services/T123/B123/abcdefghij12345',
    });
    const saveOf = (label: string) => ({
      id: VALID_ID,
      kind: 'slack' as const,
      label,
      host: 'hooks.slack.com',
      keyId: 'k1',
      envelope: 'AQID',
    });

    // Valid labels (including trimmed spaces, variation-selector emoji, ZWJ joined emoji, and astral code-point cap).
    for (const okLabel of ['Kênh #hop-giao-ban', '  Nhóm Kinh doanh  ', '⚠️ Cảnh báo', '👩‍💻 Dev', 'a'.repeat(CHAT_LABEL_MAX), '😀'.repeat(CHAT_LABEL_MAX)]) {
      const callParsed = zChatChannelSaveCall.safeParse(callOf(okLabel));
      const saveParsed = zChatChannelSave.safeParse(saveOf(okLabel));
      expect(callParsed.success).toBe(true);
      expect(saveParsed.success).toBe(true);
      if (callParsed.success) expect(callParsed.data.label).toBe(okLabel.trim());
      if (saveParsed.success) expect(saveParsed.data.label).toBe(okLabel.trim());
    }

    const badLabels = [
      '',
      '   ',
      '\u00a0',
      '\u200B',
      '  \u200B  ',
      '\u200D',
      '  \u200D  ',
      '\uFEFF',
      '\u2800',
      '\u3164',
      '\uFE0F',
      'Kênh\u202Eabc',
      'Kênh\u2066abc\u2069',
      'Kênh\u200Fabc',
      'Kênh\u061Cabc',
      'Kênh\u034Fabc',
      'Kênh\u00ADabc',
      'Kênh\u{E0001}abc',
      'Kênh\nMới',
      'Kênh\r\nMới',
      'Kênh\n',
      '\nKênh',
      'Kênh\tMới',
      'Kênh\u0000Mới',
      'Kênh\u0007Mới',
      'Kênh\u001FMới',
      'Kênh\u007FMới',
      'Kênh\u0085Mới',
      'Kênh\u2028Mới',
      'Kênh\u2029Mới',
      'Kênh\ud800Mới',
      'Kênh\udc00Mới',
      'a'.repeat(CHAT_LABEL_MAX + 1),
      '😀'.repeat(CHAT_LABEL_MAX + 1),
    ];
    for (const badLabel of badLabels) {
      expect(zChatChannelSaveCall.safeParse(callOf(badLabel)).success).toBe(false);
      expect(zChatChannelSave.safeParse(saveOf(badLabel)).success).toBe(false);
    }
  });

  it('keeps meeting-chat.ts free of Hermes-forbidden regex tokens and em dashes', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(resolve(here, '../src/meeting-chat.ts'), 'utf8');
    expect(source).not.toMatch(/\\p\{|\\P\{|\(\?<=|\(\?<!/);
    expect(source).not.toContain('\u2014');
  });
});
