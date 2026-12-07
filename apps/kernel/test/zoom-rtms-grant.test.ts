// SPDX-License-Identifier: AGPL-3.0-only
// The stream grant of the meeting bot (L4b-3b, #6152, ADR-0052): nothing is minted unless every stream address of the notice is a Zoom one; the handshake signature is made here, so the client secret never reaches
// the bot container; no address, id or secret rides in an error. Pure functions, no database.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RTMS_SERVER_URLS_KEPT } from '@ludy/channel';
import { BOT_SECRET_FORMAT } from '../src/auth-bot.ts';
import {
  MAX_RTMS_SERVER_URLS,
  MAX_STREAM_GRANT_SECONDS,
  StreamGrantError,
  checkRtmsServerUrls,
  mintStreamGrant,
  rtmsAddressAllowed,
  rtmsHandshakeSignature,
  selectRtmsWsUrls,
  type StreamGrantInput,
} from '../src/zoom-rtms-grant.ts';

const ZOOM = 'wss://rtms-sg.zoom.us/signaling/abc?x=1';
const SECRET = 'zoom-client-secret-that-must-not-leak';
const BASE: StreamGrantInput = {
  serverUrls: [ZOOM],
  meetingUuid: 'aBc/dEf+123==',
  streamId: 'stream-0001',
  clientId: 'AbCdEf123',
  clientSecret: SECRET,
  sinkToken: 'T'.repeat(43),
  meetingId: '0b9e3c34-6a52-4c1e-9d1f-2f6f1f2a7c11',
  nowMs: Date.UTC(2026, 11, 3, 1, 0, 0),
  maxSeconds: 3600,
};

const isRefused = (run: () => unknown): boolean => {
  try {
    run();
    return false;
  } catch {
    return true;
  }
};

function refusal(run: () => unknown): StreamGrantError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(StreamGrantError);
    return error as StreamGrantError;
  }
  throw new Error('expected a refusal');
}

describe('the stream addresses of a Zoom notice (#6152)', () => {
  it('accepts a wss address on a Zoom host, on port 443 or none, and nothing else', () => {
    for (const address of [ZOOM, 'wss://zoom.us/x', 'wss://a.b.zoom.us:443/x', 'WSS://RTMS.ZOOM.US/x']) expect(rtmsAddressAllowed(address), address).toBe(true);
    for (const address of [
      'ws://rtms.zoom.us/x',
      'https://rtms.zoom.us/x',
      'wss://rtms.zoom.us:8443/x',
      'wss://user:pw@rtms.zoom.us/x',
      'wss://zoom.us@evil.example.com/x',
      'wss://evilzoom.us/x',
      'wss://zoom.us.evil.example.com/x',
      'wss://rtms.zoom.com/x',
      'wss://127.0.0.1/x',
      'wss://[::1]/x',
      // A fragment is no part of a stream address (#7100).
      'wss://rtms.zoom.us/x#frag',
      'wss://rtms.zoom.us#',
      'wss://evil.example.com/zoom.us',
      'not a url',
      '',
    ]) {
      expect(rtmsAddressAllowed(address), address).toBe(false);
    }
    for (const value of [undefined, null, 5, {}, ['x']]) expect(rtmsAddressAllowed(value)).toBe(false);
  });

  it('refuses the whole list when one address is not a Zoom one, with a code that names no address', () => {
    expect(checkRtmsServerUrls([ZOOM, 'wss://zoom.us/other'])).toBe(ZOOM);
    const bad = 'wss://attacker.example.com/secret-path';
    const error = refusal(() => checkRtmsServerUrls([ZOOM, bad]));
    expect(error.code).toBe('RTMS_HOST_REFUSED');
    expect(error.message).toBe('RTMS_HOST_REFUSED');
    expect(`${error.message} ${JSON.stringify(error)}`).not.toContain('attacker');
    for (const value of [undefined, 'wss://zoom.us', [], [5], Array.from({ length: MAX_RTMS_SERVER_URLS + 1 }, () => ZOOM)]) {
      expect(refusal(() => checkRtmsServerUrls(value)).code).toBe('RTMS_URLS_INVALID');
    }
  });

  it('drops only srt:// transport entries so bad schemes and non-Zoom hosts still fail closed, and rejects lists exceeding MAX_RTMS_SERVER_URLS', () => {
    expect(MAX_RTMS_SERVER_URLS).toBeLessThan(RTMS_SERVER_URLS_KEPT);
    expect(selectRtmsWsUrls([ZOOM, 'srt://rtms-sg.zoom.us:9/media', 'SRT://rtms.zoom.us:9/backup'])).toEqual([ZOOM]);
    const mixed = [ZOOM, 'srt://rtms-sg.zoom.us:9/media', 'ws://rtms-sg.zoom.us/plain', 'http://rtms-sg.zoom.us/web', 'wss://evil.example.com/x'];
    expect(selectRtmsWsUrls(mixed)).toEqual([ZOOM, 'ws://rtms-sg.zoom.us/plain', 'http://rtms-sg.zoom.us/web', 'wss://evil.example.com/x']);
    expect(refusal(() => checkRtmsServerUrls(selectRtmsWsUrls(mixed))).code).toBe('RTMS_HOST_REFUSED');
    expect(refusal(() => checkRtmsServerUrls(selectRtmsWsUrls(['srt://rtms-sg.zoom.us:9/media']))).code).toBe('RTMS_URLS_INVALID');
    expect(refusal(() => checkRtmsServerUrls(selectRtmsWsUrls(Array.from({ length: RTMS_SERVER_URLS_KEPT }, () => ZOOM)))).code).toBe('RTMS_URLS_INVALID');
  });
});

describe('the handshake signature (#6152)', () => {
  it('is the HMAC-SHA256, in hex, of client_id,meeting_uuid,rtms_stream_id under the client secret, and changes with every part', () => {
    const expected = createHmac('sha256', SECRET).update(`${BASE.clientId},${BASE.meetingUuid},${BASE.streamId}`).digest('hex');
    const signature = rtmsHandshakeSignature(BASE.clientId, SECRET, BASE.meetingUuid, BASE.streamId);
    expect(signature).toBe(expected);
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    for (const other of [
      rtmsHandshakeSignature('Other123', SECRET, BASE.meetingUuid, BASE.streamId),
      rtmsHandshakeSignature(BASE.clientId, 'another-secret', BASE.meetingUuid, BASE.streamId),
      rtmsHandshakeSignature(BASE.clientId, SECRET, 'other-meeting', BASE.streamId),
      rtmsHandshakeSignature(BASE.clientId, SECRET, BASE.meetingUuid, 'other-stream'),
    ]) {
      expect(other).not.toBe(signature);
    }
  });

  it('refuses an id with a character no Zoom id has, and an empty secret, without echoing them', () => {
    expect(refusal(() => rtmsHandshakeSignature(BASE.clientId, SECRET, 'a,b', BASE.streamId)).code).toBe('RTMS_FIELD_INVALID');
    expect(refusal(() => rtmsHandshakeSignature(BASE.clientId, SECRET, BASE.meetingUuid, 'a b')).code).toBe('RTMS_FIELD_INVALID');
    expect(refusal(() => rtmsHandshakeSignature('id with space', SECRET, BASE.meetingUuid, BASE.streamId)).code).toBe('RTMS_FIELD_INVALID');
    expect(refusal(() => rtmsHandshakeSignature(BASE.clientId, '', BASE.meetingUuid, BASE.streamId)).code).toBe('RTMS_SECRET_MISSING');
  });
});

describe('the grant text for the bot container (#6152)', () => {
  it('is the strict JSON the container reads, holds the one address and the signature, and never the client secret', () => {
    const text = mintStreamGrant(BASE);
    const grant = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(grant).sort()).toEqual(['expiresAtMs', 'maxSeconds', 'meetingId', 'sinkToken', 'stream', 'version']);
    expect(grant.meetingId).toBe(BASE.meetingId);
    expect(grant.sinkToken).toBe(BASE.sinkToken);
    expect(grant.version).toBe(1);
    expect(Object.keys(grant.stream as object).sort()).toEqual(['meetingUuid', 'serverUrl', 'signature', 'streamId']);
    expect(grant.stream).toEqual({
      serverUrl: ZOOM,
      meetingUuid: BASE.meetingUuid,
      streamId: BASE.streamId,
      signature: rtmsHandshakeSignature(BASE.clientId, SECRET, BASE.meetingUuid, BASE.streamId),
    });
    expect(grant.expiresAtMs).toBe(BASE.nowMs + 3600 * 1000);
    expect(grant.maxSeconds).toBe(3600);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(BASE.clientId);
  });

  it('mints nothing for a non-Zoom address (the host check comes first), a bad sink token or a life out of range', () => {
    expect(refusal(() => mintStreamGrant({ ...BASE, serverUrls: ['wss://attacker.example.com/x'] })).code).toBe('RTMS_HOST_REFUSED');
    expect(refusal(() => mintStreamGrant({ ...BASE, serverUrls: [ZOOM, 'ws://zoom.us/x'] })).code).toBe('RTMS_HOST_REFUSED');
    expect(refusal(() => mintStreamGrant({ ...BASE, sinkToken: 'short' })).code).toBe('RTMS_FIELD_INVALID');
    // The token is exactly what the exchange accepts: 43 base64url characters. A longer one, a shorter one, and the characters of base64 that are not base64url are refused here, not at the exchange.
    for (const token of ['T'.repeat(42), 'T'.repeat(44), `${'T'.repeat(42)}=`, `${'T'.repeat(42)}+`, `${'T'.repeat(42)}/`, `${'T'.repeat(42)}.`, `${'T'.repeat(42)} `]) {
      expect(refusal(() => mintStreamGrant({ ...BASE, sinkToken: token })).code, token).toBe('RTMS_FIELD_INVALID');
    }
    expect(mintStreamGrant({ ...BASE, sinkToken: `${'a-_'.repeat(14)}a` })).toContain('"sinkToken"');
    // The rule is the exchange's own: a token the route would refuse is never minted into a grant.
    for (const token of ['T'.repeat(43), 'T'.repeat(42), `${'T'.repeat(42)}=`, `${'T'.repeat(42)}+`, `${'a-_'.repeat(14)}a`]) {
      expect(BOT_SECRET_FORMAT.test(token), token).toBe(!isRefused(() => mintStreamGrant({ ...BASE, sinkToken: token })));
    }
    // The meeting is Ludy's: a UUID. Nothing else (an empty id, a Zoom uuid, a path) is minted.
    for (const meetingId of ['', 'not-a-uuid', 'aBc/dEf+123==', `${BASE.meetingId}x`, BASE.meetingId.replace(/-/g, '')]) {
      expect(refusal(() => mintStreamGrant({ ...BASE, meetingId })).code, meetingId).toBe('RTMS_FIELD_INVALID');
    }
    expect(refusal(() => mintStreamGrant({ ...BASE, maxSeconds: 0 })).code).toBe('RTMS_FIELD_INVALID');
    expect(refusal(() => mintStreamGrant({ ...BASE, maxSeconds: MAX_STREAM_GRANT_SECONDS + 1 })).code).toBe('RTMS_FIELD_INVALID');
    expect(mintStreamGrant({ ...BASE, maxSeconds: MAX_STREAM_GRANT_SECONDS })).toContain('"version":1');
  });
});
