// SPDX-License-Identifier: AGPL-3.0-only
// SSRF-safe channel avatar downloader tests (#9013): host allowlist, HTTPS/credential/port checks,
// redirect bounds, magic-byte validation (PNG/JPEG/WebP only), SVG/HTML rejection, and 96 KiB / 128 KiB limits.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AVATAR_DATA_URL_MAX_BYTES,
  AVATAR_FETCH_MAX_BYTES,
  AVATAR_RAW_DATA_URL_FIT_BYTES,
  encodeVerifiedAvatarBytes,
  fetchChannelAvatarDataUrl,
  fetchChannelAvatarResult,
  isAllowedAvatarHost,
  sniffAvatarMime,
} from '../src/channel-avatar-fetch.ts';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP_BYTES = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);

describe('isAllowedAvatarHost & sniffAvatarMime', () => {
  it('accepts approved provider CDN hosts and rejects lookalikes, private IPs, and unknown hosts', () => {
    for (const host of [
      'graph.facebook.com',
      'scontent.xx.fbcdn.net',
      'scontent-hkg4-1.cdninstagram.com',
      'lookaside.fbsbx.com',
      'yt3.ggpht.com',
      'lh3.googleusercontent.com',
      'p16-sign-sg.tiktokcdn.com',
      'pbs.twimg.com',
      'media.licdn.com',
      's120-ava-talk.zdn.vn',
      's120-ava-talk.zadn.vn',
      's240-ava-talk.zalocdn.com',
    ]) {
      expect(isAllowedAvatarHost(host), host).toBe(true);
    }

    for (const host of [
      '',
      'evil.example',
      'fbcdn.net',
      'fbcdn.net.evil.com',
      'graph.facebook.com.evil.com',
      '127.0.0.1',
      '169.254.169.254',
      'localhost',
    ]) {
      expect(isAllowedAvatarHost(host), host).toBe(false);
    }
  });

  it('sniffs PNG, JPEG, and WebP magic bytes and refuses SVG, HTML, GIF, and text', () => {
    expect(sniffAvatarMime(PNG_BYTES)).toBe('image/png');
    expect(sniffAvatarMime(JPEG_BYTES)).toBe('image/jpeg');
    expect(sniffAvatarMime(WEBP_BYTES)).toBe('image/webp');
    expect(sniffAvatarMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(sniffAvatarMime(Buffer.from('<!doctype html><html></html>'))).toBeNull();
    expect(sniffAvatarMime(Buffer.from('GIF89a\x01\x00\x01\x00'))).toBeNull();
    expect(sniffAvatarMime(new Uint8Array(0))).toBeNull();
  });
  it('encodes verified PNG, JPEG, and WebP raw bytes and refuses SVG, empty, and oversized buffers (#11991)', () => {
    expect(encodeVerifiedAvatarBytes(PNG_BYTES)).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    expect(encodeVerifiedAvatarBytes(JPEG_BYTES)).toBe(`data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`);
    expect(encodeVerifiedAvatarBytes(WEBP_BYTES)).toBe(`data:image/webp;base64,${WEBP_BYTES.toString('base64')}`);
    expect(encodeVerifiedAvatarBytes(new Uint8Array(0))).toBeNull();
    expect(encodeVerifiedAvatarBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBeNull();
    expect(encodeVerifiedAvatarBytes(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(encodeVerifiedAvatarBytes(Buffer.concat([PNG_BYTES, Buffer.alloc(AVATAR_FETCH_MAX_BYTES + 1, 1)]))).toBeNull();
    expect(encodeVerifiedAvatarBytes(Buffer.concat([JPEG_BYTES, Buffer.alloc(AVATAR_FETCH_MAX_BYTES - JPEG_BYTES.length, 3)]))).toBeNull();
    const maxFittingJpeg = Buffer.concat([JPEG_BYTES, Buffer.alloc(AVATAR_RAW_DATA_URL_FIT_BYTES - JPEG_BYTES.length, 3)]);
    expect(encodeVerifiedAvatarBytes(maxFittingJpeg)).not.toBeNull();
  });
});

describe('fetchChannelAvatarDataUrl', () => {
  let server: Server;
  let port = 0;
  const seenHeaders: Array<{ cookie?: string; authorization?: string; path: string }> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = req.url ?? '/';
      seenHeaders.push({
        path,
        ...(typeof req.headers.cookie === 'string' ? { cookie: req.headers.cookie } : {}),
        ...(typeof req.headers.authorization === 'string' ? { authorization: req.headers.authorization } : {}),
      });
      if (path === '/ok.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(PNG_BYTES);
      } else if (path === '/ok.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(JPEG_BYTES);
      } else if (path === '/ok.webp') {
        res.writeHead(200, { 'content-type': 'image/webp' });
        res.end(WEBP_BYTES);
      } else if (path === '/spoofed-svg') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      } else if (path === '/oversize') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(Buffer.concat([PNG_BYTES, Buffer.alloc(AVATAR_FETCH_MAX_BYTES + 100, 7)]));
      } else if (path === '/over-data-url-cap') {
        // Under 98,304 raw bytes, but base64 + prefix exceeds 131,072 bytes SQL CHECK cap.
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(Buffer.concat([JPEG_BYTES, Buffer.alloc(AVATAR_FETCH_MAX_BYTES - JPEG_BYTES.length, 3)]));
      } else if (path === '/redir-1') {
        res.writeHead(302, { location: '/redir-2' });
        res.end();
      } else if (path === '/redir-2') {
        res.writeHead(302, { location: '/ok.png' });
        res.end();
      } else if (path === '/redir-too-many') {
        res.writeHead(302, { location: '/redir-1' });
        res.end();
      } else if (path === '/redir-evil') {
        res.writeHead(302, { location: `http://evil.example:${port}/ok.png` });
        res.end();
      } else if (path === '/transient-503') {
        res.writeHead(503);
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const cdnEgress = {
    httpsOnly: false,
    anyPort: true,
    hostAllowed: isAllowedAvatarHost,
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    allowed: (addr: string) => addr === '127.0.0.1',
  };

  it('rejects non-HTTPS, unlisted hosts, credentials, custom ports, and private IPs under default egress', async () => {
    await expect(fetchChannelAvatarDataUrl('http://scontent.xx.fbcdn.net/avatar.png')).resolves.toBeNull();
    await expect(fetchChannelAvatarDataUrl('https://evil.example/avatar.png')).resolves.toBeNull();
    await expect(fetchChannelAvatarDataUrl('https://user:pass@scontent.xx.fbcdn.net/avatar.png')).resolves.toBeNull();
    await expect(fetchChannelAvatarDataUrl('https://scontent.xx.fbcdn.net:8443/avatar.png')).resolves.toBeNull();
    await expect(fetchChannelAvatarDataUrl('https://127.0.0.1/avatar.png')).resolves.toBeNull();
    await expect(fetchChannelAvatarDataUrl('https://169.254.169.254/latest/meta-data/')).resolves.toBeNull();
  });

  it('downloads PNG, JPEG, and WebP from an allowed CDN host without cookies or auth headers', async () => {
    const png = await fetchChannelAvatarDataUrl(`http://scontent.xx.fbcdn.net:${port}/ok.png`, { egress: cdnEgress });
    expect(png).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);

    const jpg = await fetchChannelAvatarDataUrl(`http://scontent-1.cdninstagram.com:${port}/ok.jpg`, { egress: cdnEgress });
    expect(jpg).toBe(`data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`);

    const webp = await fetchChannelAvatarDataUrl(`http://yt3.ggpht.com:${port}/ok.webp`, { egress: cdnEgress });
    expect(webp).toBe(`data:image/webp;base64,${WEBP_BYTES.toString('base64')}`);
    expect(Buffer.byteLength(png!, 'utf8')).toBeLessThanOrEqual(AVATAR_DATA_URL_MAX_BYTES);

    for (const h of seenHeaders) {
      expect(h.cookie).toBeUndefined();
      expect(h.authorization).toBeUndefined();
    }
  });

  it('rejects spoofed SVG payloads, oversized bodies, >128 KiB encoded URLs, >2 redirects, and off-allowlist redirects', async () => {
    await expect(fetchChannelAvatarDataUrl(`http://scontent.xx.fbcdn.net:${port}/spoofed-svg`, { egress: cdnEgress })).resolves.toBeNull();
    await expect(fetchChannelAvatarDataUrl(`http://scontent.xx.fbcdn.net:${port}/oversize`, { egress: cdnEgress })).resolves.toBeNull();
    await expect(fetchChannelAvatarDataUrl(`http://scontent.xx.fbcdn.net:${port}/over-data-url-cap`, { egress: cdnEgress })).resolves.toBeNull();
    await expect(fetchChannelAvatarDataUrl(`http://scontent.xx.fbcdn.net:${port}/redir-1`, { egress: cdnEgress })).resolves.toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    await expect(fetchChannelAvatarDataUrl(`http://scontent.xx.fbcdn.net:${port}/redir-too-many`, { egress: cdnEgress })).resolves.toBeNull();
    await expect(fetchChannelAvatarDataUrl(`http://scontent.xx.fbcdn.net:${port}/redir-evil`, { egress: cdnEgress })).resolves.toBeNull();
    await expect(fetchChannelAvatarResult(`http://scontent.xx.fbcdn.net:${port}/transient-503`, { egress: cdnEgress })).resolves.toEqual({ kind: 'transient' });
    await expect(fetchChannelAvatarResult(`http://scontent.xx.fbcdn.net:${port}/spoofed-svg`, { egress: cdnEgress })).resolves.toEqual({ kind: 'invalid' });
    await expect(fetchChannelAvatarResult(`http://scontent.xx.fbcdn.net:${port}/missing`, { egress: cdnEgress })).resolves.toEqual({ kind: 'invalid' });
  });
});
