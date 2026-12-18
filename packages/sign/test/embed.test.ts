// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for @ludy/sign zero-dependency Embedded Signing SDK (#9930, eSign Wave 34B, Gap A7).
import { describe, expect, it, vi } from 'vitest';
import {
  LUDY_SIGN_EMBED_SANDBOX,
  buildLudySignEmbedUrl,
  createLudySignEmbed,
  parseLudySignEmbedEvent,
  type LudySignEmbedIframeLike,
  type LudySignEmbedMessageEventLike,
} from '../src/embed.ts';

function makeMockDom() {
  const attrs = new Map<string, string>();
  let removed = false;
  const contentWindow = { id: 'iframe-win-1' };
  const iframe: LudySignEmbedIframeLike = {
    src: '',
    title: '',
    referrerPolicy: '',
    allow: '',
    contentWindow,
    style: { width: '', height: '', border: '' },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    remove() {
      removed = true;
    },
  };
  const appended: LudySignEmbedIframeLike[] = [];
  const listeners = new Set<(event: LudySignEmbedMessageEventLike) => void>();

  return {
    attrs,
    iframe,
    contentWindow,
    appended,
    listeners,
    isRemoved: () => removed,
    container: {
      appendChild(node: LudySignEmbedIframeLike) {
        appended.push(node);
        return node;
      },
    },
    documentRef: {
      createElement(_tag: 'iframe') {
        return iframe;
      },
    },
    windowRef: {
      addEventListener(_type: 'message', listener: (event: LudySignEmbedMessageEventLike) => void) {
        listeners.add(listener);
      },
      removeEventListener(_type: 'message', listener: (event: LudySignEmbedMessageEventLike) => void) {
        listeners.delete(listener);
      },
    },
    dispatchMessage(event: LudySignEmbedMessageEventLike) {
      for (const fn of listeners) fn(event);
    },
  };
}

describe('buildLudySignEmbedUrl', () => {
  it('builds a canonical https embed URL with token strictly in the URL fragment', () => {
    const res = buildLudySignEmbedUrl({
      baseUrl: 'https://App.Ludy.VN/',
      orgSlug: 'Minh-Anh',
      token: 'test_embed_token_aaaaaaaaaaaaaaaa',
    });
    expect(res.origin).toBe('https://app.ludy.vn');
    expect(res.url).toBe('https://app.ludy.vn/-/sign?embed=1&org=minh-anh#test_embed_token_aaaaaaaaaaaaaaaa');
    expect(res.url.split('#')[0]).not.toContain('test_embed_token_');
  });

  it('rejects non-HTTPS baseUrl, credentials, query strings, invalid orgSlug, and invalid tokens', () => {
    expect(() =>
      buildLudySignEmbedUrl({ baseUrl: 'http://app.ludy.vn', orgSlug: 'acme', token: 'a'.repeat(32) }),
    ).toThrow(/https/i);
    expect(() =>
      buildLudySignEmbedUrl({ baseUrl: 'https://user:pass@app.ludy.vn', orgSlug: 'acme', token: 'a'.repeat(32) }),
    ).toThrow(/credentials/i);
    expect(() =>
      buildLudySignEmbedUrl({ baseUrl: 'https://app.ludy.vn/?x=1', orgSlug: 'acme', token: 'a'.repeat(32) }),
    ).toThrow(/query/i);
    expect(() =>
      buildLudySignEmbedUrl({ baseUrl: 'https://app.ludy.vn', orgSlug: '../bad', token: 'a'.repeat(32) }),
    ).toThrow(/slug/i);
    expect(() =>
      buildLudySignEmbedUrl({ baseUrl: 'https://app.ludy.vn', orgSlug: 'acme', token: 'short' }),
    ).toThrow(/token/i);
  });
});

describe('parseLudySignEmbedEvent', () => {
  it('accepts narrow non-PII lifecycle events and strips extra properties', () => {
    expect(
      parseLudySignEmbedEvent({
        type: 'ludy:sign:signed',
        status: 'signed',
        token: 'should-not-pass-through',
      }),
    ).toEqual({ type: 'ludy:sign:signed', status: 'signed' });
    expect(parseLudySignEmbedEvent({ type: 'ludy:sign:ready' })).toEqual({ type: 'ludy:sign:ready' });
  });

  it('rejects unknown types and non-object payloads', () => {
    expect(parseLudySignEmbedEvent(null)).toBeNull();
    expect(parseLudySignEmbedEvent('ludy:sign:ready')).toBeNull();
    expect(parseLudySignEmbedEvent({ type: 'other:event' })).toBeNull();
    expect(parseLudySignEmbedEvent({ type: 'ludy:sign:ready', status: 123 })).toBeNull();
  });
});

describe('createLudySignEmbed', () => {
  it('mounts sandboxed iframe, verifies event origin and source, dispatches callbacks, and cleans up on destroy()', () => {
    const dom = makeMockDom();
    const onReady = vi.fn();
    const onSigned = vi.fn();
    const onDeclined = vi.fn();
    const onError = vi.fn();
    const onEvent = vi.fn();

    const instance = createLudySignEmbed({
      container: dom.container,
      baseUrl: 'https://app.ludy.vn',
      orgSlug: 'acme-vn',
      token: 'test_embed_token_bbbbbbbbbbbbbbbb',
      title: 'Sign Contract',
      height: '800px',
      onReady,
      onSigned,
      onDeclined,
      onError,
      onEvent,
      documentRef: dom.documentRef,
      windowRef: dom.windowRef,
    });

    expect(dom.appended).toHaveLength(1);
    expect(dom.attrs.get('sandbox')).toBe(LUDY_SIGN_EMBED_SANDBOX);
    expect(dom.iframe.referrerPolicy).toBe('no-referrer');
    expect(dom.iframe.title).toBe('Sign Contract');
    expect(dom.iframe.style.height).toBe('800px');
    expect(instance.src).toBe('https://app.ludy.vn/-/sign?embed=1&org=acme-vn#test_embed_token_bbbbbbbbbbbbbbbb');

    // Wrong origin is ignored.
    dom.dispatchMessage({
      origin: 'https://evil.example.com',
      source: dom.contentWindow,
      data: { type: 'ludy:sign:signed', status: 'signed' },
    });
    expect(onSigned).not.toHaveBeenCalled();

    // Wrong source window is ignored.
    dom.dispatchMessage({
      origin: 'https://app.ludy.vn',
      source: { id: 'other-window' },
      data: { type: 'ludy:sign:signed', status: 'signed' },
    });
    expect(onSigned).not.toHaveBeenCalled();

    // Valid origin + source dispatches lifecycle callbacks.
    dom.dispatchMessage({
      origin: 'https://app.ludy.vn',
      source: dom.contentWindow,
      data: { type: 'ludy:sign:ready', status: 'ready' },
    });
    dom.dispatchMessage({
      origin: 'https://app.ludy.vn',
      source: dom.contentWindow,
      data: { type: 'ludy:sign:signed', status: 'signed' },
    });
    dom.dispatchMessage({
      origin: 'https://app.ludy.vn',
      source: dom.contentWindow,
      data: { type: 'ludy:sign:declined', status: 'declined' },
    });
    dom.dispatchMessage({
      origin: 'https://app.ludy.vn',
      source: dom.contentWindow,
      data: { type: 'ludy:sign:error', status: 'expired' },
    });

    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onSigned).toHaveBeenCalledTimes(1);
    expect(onDeclined).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith({ type: 'ludy:sign:error', status: 'expired' });
    expect(onEvent).toHaveBeenCalledTimes(4);

    // destroy() removes listener and iframe (idempotent).
    instance.destroy();
    instance.destroy();
    expect(dom.isRemoved()).toBe(true);
    expect(dom.listeners.size).toBe(0);
  });
});
