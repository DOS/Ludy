// SPDX-License-Identifier: AGPL-3.0-only
// The grant crove-bot is started with and its egress allowlist (L4b-4, #6082): what is accepted, every way a grant can be wrong, and the addresses a stream may be read from.
import { describe, expect, it } from 'vitest';
import { AllowlistError, DEFAULT_ALLOWED_HOSTS, GrantError, KernelUrlError, MAX_GRANT_BYTES, MAX_GRANT_SECONDS, hostAllowed, parseAllowedHosts, parseGrant, parseKernelUrl } from '../src/grant.ts';
import { wavOfPcm16 } from '../src/wav.ts';

const NOW = 1_800_000_000_000;
const good = (over: Record<string, unknown> = {}, stream: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 1,
    stream: { serverUrl: 'wss://rtms.zoom.us/s', meetingUuid: 'abc==', streamId: 'stream-1', signature: 'sig-0123456789abcdef', ...stream },
    sinkToken: 'token-0123456789abcdef',
    expiresAtMs: NOW + 3600_000,
    maxSeconds: 3600,
    ...over,
  });
const code = (text: string, allowed = DEFAULT_ALLOWED_HOSTS): string | null => {
  try {
    parseGrant(text, NOW, allowed);
    return null;
  } catch (error) {
    return error instanceof GrantError ? error.code : 'OTHER';
  }
};

describe('parseGrant', () => {
  it('reads a grant', () => {
    expect(parseGrant(good(), NOW, DEFAULT_ALLOWED_HOSTS)).toEqual({
      stream: { serverUrl: 'wss://rtms.zoom.us/s', meetingUuid: 'abc==', streamId: 'stream-1', signature: 'sig-0123456789abcdef' },
      sinkToken: 'token-0123456789abcdef',
      expiresAtMs: NOW + 3600_000,
      maxSeconds: 3600,
    });
  });

  it('refuses text that is no grant, of every shape, with the code and never a value of the grant', () => {
    const bad = [
      '',
      'not json',
      '[]',
      'null',
      good({ version: 2 }),
      good({ sinkToken: 'short' }),
      good({ sinkToken: 5 }),
      good({ maxSeconds: 0 }),
      good({ maxSeconds: MAX_GRANT_SECONDS + 1 }),
      good({ maxSeconds: 1.5 }),
      good({ expiresAtMs: 'soon' }),
      good({}, { meetingUuid: 'has space' }),
      good({}, { streamId: '' }),
      good({}, { signature: 'tiny' }),
      good({}, { serverUrl: 5 }),
      'x'.repeat(MAX_GRANT_BYTES + 1),
    ];
    for (const text of bad) expect(code(text), text.slice(0, 40)).toBe('GRANT_MALFORMED');
    try {
      parseGrant(good({ sinkToken: 'short' }), NOW, DEFAULT_ALLOWED_HOSTS);
    } catch (error) {
      expect((error as Error).message).toBe('GRANT_MALFORMED');
    }
  });

  it('is strict: a key it does not know, at the top or in the stream, makes it no grant', () => {
    expect(code(good({ extra: 'x' }))).toBe('GRANT_MALFORMED');
    expect(code(good({}, { extra: 'x' }))).toBe('GRANT_MALFORMED');
    expect(code(good({ version: 1 }))).toBeNull();
  });

  it('refuses an expired grant and one that lasts longer than any meeting, and an address off the allowlist', () => {
    expect(code(good({ expiresAtMs: NOW }))).toBe('GRANT_EXPIRED');
    expect(code(good({ expiresAtMs: NOW + (MAX_GRANT_SECONDS + 1) * 1000 }))).toBe('GRANT_EXPIRED');
    expect(code(good({}, { serverUrl: 'wss://evil.example.invalid/s' }))).toBe('GRANT_HOST_REFUSED');
  });

  it('accepts an optional UUID meetingId and refuses malformed meetingId values', () => {
    const meetingId = '11111111-2222-4333-8444-555555555555';
    expect(parseGrant(good({ meetingId }), NOW, DEFAULT_ALLOWED_HOSTS).meetingId).toBe(meetingId);
    const upper = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
    expect(parseGrant(good({ meetingId: upper }), NOW, DEFAULT_ALLOWED_HOSTS).meetingId).toBe(upper);
    for (const badId of ['', 123, null, 'not-a-uuid', '11111111-2222-4333-8444-55555555555z', '../other']) {
      expect(code(good({ meetingId: badId })), String(badId)).toBe('GRANT_MALFORMED');
    }
  });
});

describe('parseKernelUrl', () => {
  it('returns null when unset or blank', () => {
    expect(parseKernelUrl(undefined)).toBeNull();
    expect(parseKernelUrl('')).toBeNull();
    expect(parseKernelUrl('   \t\n ')).toBeNull();
  });

  it('accepts http and https URLs and strips trailing slashes from pathname', () => {
    const plain = parseKernelUrl('http://ludy:8080');
    expect(plain?.toString()).toBe('http://ludy:8080/');
    const withSlash = parseKernelUrl('  https://kernel.example.test:8443/  ');
    expect(withSlash?.toString()).toBe('https://kernel.example.test:8443/');
    const withPrefix = parseKernelUrl('https://kernel.example.test/sub/path///');
    expect(withPrefix?.pathname).toBe('/sub/path');
    expect(withPrefix?.toString()).toBe('https://kernel.example.test/sub/path');
  });

  it('rejects non-http(s), credentials, query strings, fragments and malformed URLs without echoing the value', () => {
    const bad = [
      'ws://ludy:8080',
      'wss://ludy:8080',
      'ftp://ludy:8080',
      'http://user:pass@ludy:8080',
      'http://user@ludy:8080',
      'http://:secret@ludy:8080',
      'http://ludy:8080?token=secret',
      'http://ludy:8080?',
      'http://ludy:8080#secret',
      'http://ludy:8080#',
      'not-a-url',
    ];
    for (const value of bad) {
      expect(() => parseKernelUrl(value), value).toThrow(KernelUrlError);
      try {
        parseKernelUrl(value);
      } catch (error) {
        expect(error).toBeInstanceOf(KernelUrlError);
        expect((error as KernelUrlError).code).toBe('KERNEL_URL_INVALID');
        expect((error as Error).message).toBe('KERNEL_URL_INVALID');
      }
    }
  });
});

describe('the egress allowlist', () => {
  const allowed = ['.zoom.us', 'media.example.test', '203.0.113.7'];
  it('takes a wss address on an allowed host, port 443 or none, and nothing else', () => {
    for (const address of ['wss://zoom.us', 'wss://a.b.zoom.us:443/x?y=1', 'wss://RTMS.ZOOM.US/x', 'wss://media.example.test', 'wss://203.0.113.7:443']) expect(hostAllowed(address, allowed), address).toBe(true);
    const refused = [
      'ws://rtms.zoom.us',
      'https://rtms.zoom.us',
      'wss://rtms.zoom.us:8443',
      'wss://user:pass@rtms.zoom.us',
      'wss://zoom.us.evil.test',
      'wss://evilzoom.us',
      'wss://other.example.test',
      'wss://203.0.113.8',
      'wss://[::1]',
      'not a url',
      '',
    ];
    for (const address of refused) expect(hostAllowed(address, allowed), address).toBe(false);
  });

  it('refuses an address with a fragment, and reads an IP literal only against an exact IP entry (#7100)', () => {
    expect(hostAllowed('wss://rtms.zoom.us/x#frag', allowed)).toBe(false);
    expect(hostAllowed('wss://rtms.zoom.us#', allowed)).toBe(false);
    // A suffix entry never matches an IP literal, however its last label reads.
    expect(hostAllowed('wss://10.0.0.1', ['.0.0.1'])).toBe(false);
    expect(hostAllowed('wss://203.0.113.7', ['.113.7', '.zoom.us'])).toBe(false);
    expect(hostAllowed('wss://203.0.113.7', ['203.0.113.7'])).toBe(true);
    expect(hostAllowed('wss://203.0.113.8', ['203.0.113.7'])).toBe(false);
  });

  it('reads the list from the environment, trimmed and lower case, and falls back to Zoom alone', () => {
    expect(parseAllowedHosts(' .Zoom.us , media.example.test ,, ')).toEqual(['.zoom.us', 'media.example.test']);
    expect(parseAllowedHosts(undefined)).toEqual(DEFAULT_ALLOWED_HOSTS);
    expect(parseAllowedHosts('  ')).toEqual(DEFAULT_ALLOWED_HOSTS);
    // Setting it replaces the default: Zoom is not added to what the operator lists.
    expect(parseAllowedHosts('media.example.test')).toEqual(['media.example.test']);
  });

  it('refuses an entry that would allow a whole registry or that is not a host name, with a fixed word and not the entry', () => {
    for (const bad of ['.', '.com', '.us', 'com', '*.zoom.us', 'https://zoom.us', 'zoom.us:443', 'zoom.us/x', '..zoom.us', 'zoom..us', '-a.zoom.us', 'bad host.us', '[::1]', '.zoom.us,.com', '.0.0.1', '.113.7', '.1']) {
      expect(() => parseAllowedHosts(bad), bad).toThrow(AllowlistError);
    }
    try {
      parseAllowedHosts('.com');
    } catch (error) {
      expect((error as Error).message).toBe('ALLOWLIST_INVALID');
    }
    // Two labels is the least: a registered name, with or without the leading dot.
    expect(parseAllowedHosts('.zoom.us,zoom.com,203.0.113.7')).toEqual(['.zoom.us', 'zoom.com', '203.0.113.7']);
  });
});

describe('wavOfPcm16', () => {
  it('wraps 16-bit mono samples in a 44 byte WAV header that names the rate and the length', () => {
    const wav = wavOfPcm16(new Uint8Array([1, 0, 2, 0, 3, 0]), 16_000);
    const view = new DataView(wav.buffer);
    expect(wav.byteLength).toBe(44 + 6);
    expect(Buffer.from(wav.subarray(0, 4)).toString()).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + 6);
    expect(Buffer.from(wav.subarray(8, 16)).toString()).toBe('WAVEfmt ');
    expect([view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint32(28, true), view.getUint16(32, true), view.getUint16(34, true)]).toEqual([1, 1, 16_000, 32_000, 2, 16]);
    expect(Buffer.from(wav.subarray(36, 40)).toString()).toBe('data');
    expect(view.getUint32(40, true)).toBe(6);
    expect([...wav.subarray(44)]).toEqual([1, 0, 2, 0, 3, 0]);
  });
});
