// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Web Share API helper and clipboard fallback (#14121).
import { describe, expect, it, vi } from 'vitest';
import {
  canNativeShare,
  shareOrCopy,
  validateSharePayload,
  type ShareNavigator,
} from '../src/lib/web-share.ts';

function abortError(): Error {
  const err = new Error('Share cancelled by user');
  err.name = 'AbortError';
  return err;
}

describe('validateSharePayload (#14121)', () => {
  it('accepts HTTPS URLs and trims fields', () => {
    expect(
      validateSharePayload({
        title: '  Tư vấn thuế  ',
        text: '  Đặt lịch tại đây  ',
        url: '  https://app.ludy.vn/-/b/acme/tu-van-thue  ',
      }),
    ).toEqual({
      title: 'Tư vấn thuế',
      text: 'Đặt lịch tại đây',
      url: 'https://app.ludy.vn/-/b/acme/tu-van-thue',
    });
  });

  it('accepts HTTP only on loopback hosts (localhost, 127.0.0.1, [::1])', () => {
    expect(validateSharePayload({ url: 'http://localhost:5173/-/b/acme/demo' })).toEqual({
      url: 'http://localhost:5173/-/b/acme/demo',
    });
    expect(validateSharePayload({ url: 'http://127.0.0.1:8080/share' })).toEqual({
      url: 'http://127.0.0.1:8080/share',
    });
    expect(validateSharePayload({ url: 'http://[::1]:5173/share' })).toEqual({
      url: 'http://[::1]:5173/share',
    });
  });

  it('accepts text-only payloads and omits blank optional fields', () => {
    expect(validateSharePayload({ title: '   ', text: 'Biên bản họp tuần', url: '  ' })).toEqual({
      text: 'Biên bản họp tuần',
    });
  });

  it('rejects empty or title-only payloads', () => {
    expect(validateSharePayload({})).toBeNull();
    expect(validateSharePayload({ title: 'Only title' })).toBeNull();
    expect(validateSharePayload({ title: '  ', text: '  ', url: '  ' })).toBeNull();
    expect(validateSharePayload(null)).toBeNull();
  });

  it('rejects unsafe, non-loopback HTTP, malformed, relative, and credentialed URLs', () => {
    const rejected = [
      'http://evil.example/phish',
      'http://localhost.evil.example/',
      'http://127.0.0.2/share',
      'javascript:alert(1)',
      'JAVASCRIPT:void(0)',
      'data:text/html,<script>alert(1)</script>',
      'blob:https://app.ludy.vn/123',
      'file:///etc/passwd',
      'ftp://app.ludy.vn/file',
      'https://user:pass@example.com/share',
      'https://user@example.com/share',
      'https://:pass@example.com/share',
      'https://@example.com/share',
      'https://example.com\\@evil.example/',
      'https://example.com/\u202eabc',
      'https:example.com/missing-slashes',
      'https://example.com/has space',
      '/-/b/acme/tu-van-thue',
      'not a url',
    ];
    for (const url of rejected) {
      expect(validateSharePayload({ title: 'Valid title', text: 'Valid text', url }), url).toBeNull();
    }
  });
});

describe('canNativeShare (#14121)', () => {
  const sample = { title: 'Booking', url: 'https://app.ludy.vn/-/b/acme/demo' };

  it('returns false outside a secure context', () => {
    const nav: ShareNavigator = { share: vi.fn(async () => undefined) };
    expect(canNativeShare(sample, nav, false)).toBe(false);
    // In Node without window.isSecureContext, omitting isSecureContext also fails closed.
    expect(canNativeShare(sample, nav)).toBe(false);
  });

  it('returns false when navigator or navigator.share is missing', () => {
    expect(canNativeShare(sample, undefined, true)).toBe(false);
    expect(canNativeShare(sample, {}, true)).toBe(false);
  });

  it('returns true when share exists without canShare and payload is valid', () => {
    const nav: ShareNavigator = { share: vi.fn(async () => undefined) };
    expect(canNativeShare(sample, nav, true)).toBe(true);
    expect(canNativeShare(undefined, nav, true)).toBe(true);
  });

  it('respects canShare returning true, false, or throwing', () => {
    const share = vi.fn(async () => undefined);
    expect(canNativeShare(sample, { share, canShare: () => true }, true)).toBe(true);
    expect(canNativeShare(sample, { share, canShare: () => false }, true)).toBe(false);
    expect(
      canNativeShare(
        sample,
        {
          share,
          canShare: () => {
            throw new TypeError('unsupported');
          },
        },
        true,
      ),
    ).toBe(false);
  });

  it('rejects invalid payloads without calling canShare', () => {
    const canShare = vi.fn(() => true);
    const nav: ShareNavigator = { share: vi.fn(async () => undefined), canShare };
    expect(canNativeShare({ url: 'javascript:alert(1)' }, nav, true)).toBe(false);
    expect(canShare).not.toHaveBeenCalled();
  });
});

describe('shareOrCopy (#14121)', () => {
  it('invokes navigator.share when supported and returns shared', async () => {
    const share = vi.fn(async () => undefined);
    const copyText = vi.fn(async () => true);
    const result = await shareOrCopy(
      { title: '  Note  ', url: 'https://app.ludy.vn/-/note/abc' },
      { navigator: { share, canShare: () => true }, isSecureContext: true, copyText },
    );
    expect(result).toEqual({ ok: true, outcome: 'shared' });
    expect(share).toHaveBeenCalledWith({ title: 'Note', url: 'https://app.ludy.vn/-/note/abc' });
    expect(copyText).not.toHaveBeenCalled();
  });

  it('returns cancelled on AbortError without touching the clipboard', async () => {
    const share = vi.fn(async () => {
      throw abortError();
    });
    const writeText = vi.fn(async () => undefined);
    const copyText = vi.fn(async () => true);
    const result = await shareOrCopy(
      { title: 'Note', url: 'https://app.ludy.vn/-/note/abc' },
      { navigator: { share, clipboard: { writeText } }, isSecureContext: true, copyText },
    );
    expect(result).toEqual({ ok: false, outcome: 'cancelled' });
    expect(writeText).not.toHaveBeenCalled();
    expect(copyText).not.toHaveBeenCalled();
  });

  it('falls back to clipboard on non-abort share error and copies url over text', async () => {
    const share = vi.fn(async () => {
      throw new Error('NotAllowedError');
    });
    const writeText = vi.fn(async () => undefined);
    const result = await shareOrCopy(
      { title: 'Booking', text: 'Book a slot', url: 'https://app.ludy.vn/-/b/acme/demo' },
      { navigator: { share, clipboard: { writeText } }, isSecureContext: true },
    );
    expect(result).toEqual({ ok: true, outcome: 'copied' });
    expect(writeText).toHaveBeenCalledWith('https://app.ludy.vn/-/b/acme/demo');
  });

  it('falls back to clipboard when Web Share is unsupported and copies text when url is absent', async () => {
    const writeText = vi.fn(async () => undefined);
    const result = await shareOrCopy(
      { title: 'Minutes', text: 'Summary of meeting' },
      { navigator: { clipboard: { writeText } }, isSecureContext: false },
    );
    expect(result).toEqual({ ok: true, outcome: 'copied' });
    expect(writeText).toHaveBeenCalledWith('Summary of meeting');
  });

  it('returns failed when clipboard fallback fails or throws', async () => {
    const result = await shareOrCopy(
      { text: 'Summary' },
      {
        navigator: {
          clipboard: {
            writeText: vi.fn(async () => {
              throw new Error('denied');
            }),
          },
        },
        isSecureContext: false,
      },
    );
    expect(result).toEqual({ ok: false, outcome: 'failed' });

    const customFailed = await shareOrCopy(
      { text: 'Summary' },
      {
        navigator: undefined,
        isSecureContext: true,
        copyText: vi.fn(async () => {
          throw new Error('boom');
        }),
      },
    );
    expect(customFailed).toEqual({ ok: false, outcome: 'failed' });
  });

  it('returns invalid without calling share or clipboard on bad payload', async () => {
    const share = vi.fn(async () => undefined);
    const copyText = vi.fn(async () => true);
    const result = await shareOrCopy(
      { url: 'http://evil.example/x' },
      { navigator: { share }, isSecureContext: true, copyText },
    );
    expect(result).toEqual({ ok: false, outcome: 'invalid' });
    expect(share).not.toHaveBeenCalled();
    expect(copyText).not.toHaveBeenCalled();
  });

  it('skips clipboard fallback when isStale turns true before non-AbortError fallback (#14339)', async () => {
    let stale = false;
    const writeText = vi.fn(async () => undefined);
    const copyText = vi.fn(async () => true);
    const share = vi.fn(async () => {
      stale = true;
      throw new Error('NotAllowedError');
    });
    const result = await shareOrCopy(
      { title: 'Invite', url: 'https://app.ludy.vn/invite#old' },
      {
        navigator: { share, clipboard: { writeText } },
        isSecureContext: true,
        copyText,
        isStale: () => stale,
      },
    );
    expect(result).toEqual({ ok: false, outcome: 'cancelled' });
    expect(writeText).not.toHaveBeenCalled();
    expect(copyText).not.toHaveBeenCalled();
  });

  it('fails closed without sharing or copying when isStale is true or throws (#14339)', async () => {
    const share = vi.fn(async () => undefined);
    const copyText = vi.fn(async () => true);
    const alreadyStale = await shareOrCopy(
      { title: 'Invite', url: 'https://app.ludy.vn/invite#old' },
      { navigator: { share }, isSecureContext: true, copyText, isStale: () => true },
    );
    expect(alreadyStale).toEqual({ ok: false, outcome: 'cancelled' });
    expect(share).not.toHaveBeenCalled();
    expect(copyText).not.toHaveBeenCalled();

    const throwingShare = vi.fn(async () => {
      throw new Error('NotAllowedError');
    });
    let shouldThrow = false;
    const thrown = await shareOrCopy(
      { title: 'Invite', url: 'https://app.ludy.vn/invite#old' },
      {
        navigator: {
          share: async () => {
            shouldThrow = true;
            await throwingShare();
          },
        },
        isSecureContext: true,
        copyText,
        isStale: () => {
          if (shouldThrow) throw new Error('stale check boom');
          return false;
        },
      },
    );
    expect(thrown).toEqual({ ok: false, outcome: 'cancelled' });
    expect(copyText).not.toHaveBeenCalled();
  });

  it('still copies fallback link on non-AbortError when isStale remains false (#14339)', async () => {
    const writeText = vi.fn(async () => undefined);
    const share = vi.fn(async () => {
      throw new Error('NotAllowedError');
    });
    const result = await shareOrCopy(
      { title: 'Invite', url: 'https://app.ludy.vn/invite#current' },
      {
        navigator: { share, clipboard: { writeText } },
        isSecureContext: true,
        isStale: () => false,
      },
    );
    expect(result).toEqual({ ok: true, outcome: 'copied' });
    expect(writeText).toHaveBeenCalledWith('https://app.ludy.vn/invite#current');
  });
});
