// SPDX-License-Identifier: AGPL-3.0-only
// The text left for a conversation's reply box (meetings integrations B5, #3169, hardened in #11241): taken once, only by its own thread, never when old, never when the browser keeps nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REPLY_HANDOFF_MAX_AGE_MS,
  REPLY_HANDOFF_MAX_CONVERSATION_ID_LENGTH,
  REPLY_HANDOFF_MAX_TEXT_LENGTH,
  putReplyHandoff,
  takeReplyHandoff,
} from '../src/lib/reply-handoff.ts';

const KEY = 'ludy:reply-handoff';

const memory = (): Storage => {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, v),
  };
};

beforeEach(() => vi.stubGlobal('sessionStorage', memory()));
afterEach(() => vi.unstubAllGlobals());

describe('reply handoff', () => {
  it('gives the text to the box of its own conversation, once', () => {
    expect(putReplyHandoff('c1', 'Biên bản', 1_000)).toBe(true);
    expect(takeReplyHandoff('c1', 2_000)).toBe('Biên bản');
    expect(takeReplyHandoff('c1', 2_000)).toBeNull();
  });

  it('drops the text when another thread opens first, so it never reaches a later box', () => {
    putReplyHandoff('c1', 'Biên bản', 1_000);
    expect(takeReplyHandoff('c2', 2_000)).toBeNull();
    expect(takeReplyHandoff('c1', 2_000)).toBeNull();
  });

  it('drops a text older than a few minutes, and one dated in the future', () => {
    putReplyHandoff('c1', 'Biên bản', 1_000);
    expect(takeReplyHandoff('c1', 1_000 + REPLY_HANDOFF_MAX_AGE_MS + 1)).toBeNull();
    putReplyHandoff('c1', 'Biên bản', 10_000);
    expect(takeReplyHandoff('c1', 5_000)).toBeNull();
    putReplyHandoff('c1', 'Biên bản', 1_000);
    expect(takeReplyHandoff('c1', 1_000 + REPLY_HANDOFF_MAX_AGE_MS)).toBe('Biên bản');
  });

  it('ignores a value that is not ours, and a browser that keeps nothing', () => {
    sessionStorage.setItem(KEY, '{"conversationId":1}');
    expect(takeReplyHandoff('c1')).toBeNull();
    sessionStorage.setItem(KEY, 'not json');
    expect(takeReplyHandoff('c1')).toBeNull();
    vi.stubGlobal('sessionStorage', { ...memory(), setItem: () => { throw new Error('full'); } });
    expect(putReplyHandoff('c1', 'x')).toBe(false);
    // No sessionStorage at all (stubbed absent, so the case does not depend on the runner: a newer Node has a built-in one).
    vi.stubGlobal('sessionStorage', undefined);
    expect(putReplyHandoff('c1', 'x')).toBe(false);
    expect(takeReplyHandoff('c1')).toBeNull();
  });

  it('rejects NaN, Infinity, zero, and negative timestamps in both put and take', () => {
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
      expect(putReplyHandoff('c1', 'Biên bản', badNow)).toBe(false);
      expect(sessionStorage.getItem(KEY)).toBeNull();

      expect(putReplyHandoff('c1', 'Biên bản', 1_000)).toBe(true);
      expect(takeReplyHandoff('c1', badNow)).toBeNull();
      expect(sessionStorage.getItem(KEY)).toBeNull();
    }

    for (const badAt of [0, -500, null, '1000']) {
      sessionStorage.setItem(KEY, JSON.stringify({ conversationId: 'c1', text: 'Biên bản', at: badAt }));
      expect(takeReplyHandoff('c1', 2_000)).toBeNull();
      expect(sessionStorage.getItem(KEY)).toBeNull();
    }
  });

  it('validates conversationId and text bounds, and scrubs controls/BiDi/lone surrogates with NFC normalization', () => {
    // Reject invalid conversationId values (empty, whitespace, control, BiDi, lone surrogate, oversized)
    for (const badId of [
      '',
      '   ',
      ' c1 ',
      'c1 c2',
      'c1\nc2',
      'c1\u0000',
      'c1\u202E',
      'c1\uD800',
      'a'.repeat(REPLY_HANDOFF_MAX_CONVERSATION_ID_LENGTH + 1),
    ]) {
      expect(putReplyHandoff(badId, 'Biên bản', 1_000)).toBe(false);
    }

    // Reject empty-after-scrubbing or oversized text
    expect(putReplyHandoff('c1', '   \u0000\u202E\uD800  ', 1_000)).toBe(false);
    expect(putReplyHandoff('c1', 'a'.repeat(REPLY_HANDOFF_MAX_TEXT_LENGTH + 1), 1_000)).toBe(false);

    // Scrubs NUL, controls, BiDi override, lone surrogates; preserves tabs/newlines/valid emoji; normalizes Vietnamese NFD to NFC
    const dirty = 'Ba\u0309n\u0000\u0007\u202E\uD800 ghi\r\n\tDòng 2 😀';
    expect(putReplyHandoff('c1', dirty, 1_000)).toBe(true);
    expect(takeReplyHandoff('c1', 2_000)).toBe('Bản ghi\n\tDòng 2 😀');

    // Also scrubs directly injected sessionStorage payloads on takeReplyHandoff
    sessionStorage.setItem(
      KEY,
      JSON.stringify({ conversationId: 'c1', text: 'Ho\u0323p\u202E\u0000\uDC00 xong', at: 1_000 }),
    );
    expect(takeReplyHandoff('c1', 2_000)).toBe('Họp xong');
  });

  it('rejects arrays, missing own properties, and prototype-polluted payloads in takeReplyHandoff', () => {
    sessionStorage.setItem(KEY, JSON.stringify(['c1', 'Biên bản', 1_000]));
    expect(takeReplyHandoff('c1', 2_000)).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBeNull();

    // Own __proto__ key inside JSON payload
    sessionStorage.setItem(
      KEY,
      '{"conversationId":"c1","text":"Biên bản","at":1000,"__proto__":{"polluted":true}}',
    );
    expect(takeReplyHandoff('c1', 2_000)).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBeNull();

    // Inherited property on Object.prototype must not satisfy Object.hasOwn checks
    Object.defineProperty(Object.prototype, 'text', {
      value: 'polluted',
      configurable: true,
      writable: true,
    });
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ conversationId: 'c1', at: 1_000 }));
      expect(takeReplyHandoff('c1', 2_000)).toBeNull();
      expect(sessionStorage.getItem(KEY)).toBeNull();
    } finally {
      Reflect.deleteProperty(Object.prototype, 'text');
    }
  });

  it('clears any stale prior-conversation handoff when putReplyHandoff fails validation or setItem throws', () => {
    // 1. Validation failure clears prior entry
    expect(putReplyHandoff('c1', 'Biên bản mật c1', 1_000)).toBe(true);
    expect(putReplyHandoff('c2', '   \u0000', 2_000)).toBe(false);
    expect(sessionStorage.getItem(KEY)).toBeNull();
    expect(takeReplyHandoff('c1', 2_500)).toBeNull();

    // 2. Invalid conversationId or timestamp clears prior entry
    expect(putReplyHandoff('c1', 'Biên bản mật c1', 1_000)).toBe(true);
    expect(putReplyHandoff('', 'Mới', 2_000)).toBe(false);
    expect(sessionStorage.getItem(KEY)).toBeNull();

    expect(putReplyHandoff('c1', 'Biên bản mật c1', 1_000)).toBe(true);
    expect(putReplyHandoff('c2', 'Mới', Number.NaN)).toBe(false);
    expect(sessionStorage.getItem(KEY)).toBeNull();

    // 3. QuotaExceeded / setItem throw clears prior entry
    const base = memory();
    let failNextSet = false;
    vi.stubGlobal('sessionStorage', {
      ...base,
      setItem: (k: string, v: string) => {
        if (failNextSet) throw new Error('QuotaExceededError');
        base.setItem(k, v);
      },
    });
    expect(putReplyHandoff('c1', 'Biên bản mật c1', 1_000)).toBe(true);
    failNextSet = true;
    expect(putReplyHandoff('c2', 'Biên bản c2', 2_000)).toBe(false);
    expect(base.getItem(KEY)).toBeNull();
    expect(takeReplyHandoff('c1', 2_500)).toBeNull();
  });
});
