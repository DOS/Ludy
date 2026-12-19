// SPDX-License-Identifier: AGPL-3.0-only
// Who may message the worker and the offscreen document, and what a start request must look like.
import { describe, expect, it } from 'vitest';
import {
  isOwnSender,
  parseCaptureStart,
  parseLost,
  parseStartRequest,
  parseTick,
  readLost,
  readPendingScope,
  recordingElapsedMs,
  tabAddress,
  type RecordingState,
} from '../src/messages.ts';

const request = { title: 'Họp', consentMethod: 'told_at_start', consentAgreed: true, keepVideo: false, liveNotes: false, streamId: 'abc' };
const command = { target: 'offscreen', type: 'capture-start', address: 'https://app.ludy.vn', token: 'crx_t', orgId: 'o1', uploads: 'direct', ...request };

describe('sender check', () => {
  it('accepts only this extension\'s own id', () => {
    expect(isOwnSender({ id: 'me' }, 'me')).toBe(true);
    expect(isOwnSender({ id: 'other' }, 'me')).toBe(false);
    expect(isOwnSender({}, 'me')).toBe(false);
    expect(isOwnSender(undefined, 'me')).toBe(false);
    expect(isOwnSender(null, 'me')).toBe(false);
    // No own id to compare with is a refusal, not a match of two undefined values.
    expect(isOwnSender({ id: undefined }, undefined)).toBe(false);
    expect(isOwnSender({ id: '' }, '')).toBe(false);
  });
});

describe('start request', () => {
  it('takes a well-formed one', () => {
    expect(parseStartRequest(request)).toEqual(request);
  });

  it.each([
    ['a string "false" as the consent', { ...request, consentAgreed: 'false' }],
    ['a truthy string as the consent', { ...request, consentAgreed: 'yes' }],
    ['a number as keepVideo', { ...request, keepVideo: 1 }],
    ['a string as keepVideo', { ...request, keepVideo: 'false' }],
    ['a missing keepVideo', { ...request, keepVideo: undefined }],
    ['a string "false" as liveNotes', { ...request, liveNotes: 'false' }],
    ['a number as liveNotes', { ...request, liveNotes: 1 }],
    ['a missing liveNotes', { ...request, liveNotes: undefined }],
    ['an empty stream id', { ...request, streamId: '' }],
    ['a non-string title', { ...request, title: 5 }],
    ['not an object', 'start'],
    ['null', null],
  ])('refuses %s', (_name, raw) => {
    expect(parseStartRequest(raw)).toBeNull();
  });

  it('keeps liveNotes as the boolean it was sent as', () => {
    expect(parseStartRequest({ ...request, liveNotes: true })?.liveNotes).toBe(true);
    expect(parseStartRequest({ ...request, liveNotes: false })?.liveNotes).toBe(false);
    expect(parseCaptureStart({ ...command, liveNotes: true })?.liveNotes).toBe(true);
  });

  it('preserves valid optional projectId and partyId UUIDs and drops invalid ones (#8723)', () => {
    const projectId = '11111111-1111-4111-8111-111111111111';
    const partyId = '22222222-2222-4222-8222-222222222222';
    expect(parseStartRequest({ ...request, projectId, partyId })).toEqual({ ...request, projectId, partyId });
    expect(parseStartRequest({ ...request, projectId: 'not-a-uuid', partyId: '' })).toEqual(request);
    expect(parseCaptureStart({ ...command, projectId, partyId })).toEqual({ ...command, projectId, partyId });
    expect(parseCaptureStart({ ...command, projectId: 'bad', partyId: 123 })).toEqual(command);
  });

  it('is what the offscreen document also checks, with its own fields and a known consent method', () => {
    expect(parseCaptureStart(command)).toEqual(command);
    expect(parseCaptureStart({ ...command, consentAgreed: 'true' })).toBeNull();
    expect(parseCaptureStart({ ...command, keepVideo: 'false' })).toBeNull();
    expect(parseCaptureStart({ ...command, liveNotes: 'false' })).toBeNull();
    expect(parseCaptureStart({ ...command, liveNotes: undefined })).toBeNull();
    expect(parseCaptureStart({ ...command, uploads: 'ftp' })).toBeNull();
    expect(parseCaptureStart({ ...command, consentMethod: 'verbally' })).toBeNull();
    expect(parseCaptureStart({ ...command, token: undefined })).toBeNull();
    expect(parseCaptureStart({ ...command, target: 'worker' })).toBeNull();
  });
});

describe('tick', () => {
  it('takes a finite, non-negative time', () => {
    expect(parseTick({ type: 'tick', elapsedMs: 0 })).toEqual({ type: 'tick', elapsedMs: 0 });
    expect(parseTick({ type: 'tick', elapsedMs: 61_000, extra: 1 })).toEqual({ type: 'tick', elapsedMs: 61_000 });
  });

  it.each([
    ['NaN', { type: 'tick', elapsedMs: Number.NaN }],
    ['Infinity', { type: 'tick', elapsedMs: Number.POSITIVE_INFINITY }],
    ['a negative time', { type: 'tick', elapsedMs: -1 }],
    ['a string', { type: 'tick', elapsedMs: '5000' }],
    ['a missing time', { type: 'tick' }],
    ['another type', { type: 'stop', elapsedMs: 1 }],
    ['null', null],
    ['a string message', 'tick'],
  ])('refuses %s', (_label, raw) => {
    expect(parseTick(raw)).toBeNull();
  });
});

describe('recordingElapsedMs hardening (#10190)', () => {
  const baseRecording: RecordingState = {
    meetingId: 'm-1',
    title: 'Họp tuần',
    startedAt: 1_000_000,
    keepVideo: false,
    micMissing: false,
  };

  it('guards against non-finite, negative, or missing startedAt, resumedAt, elapsedMs, and nowMs', () => {
    // Normal active and zero-anchored recordings keep working.
    expect(recordingElapsedMs(baseRecording, 1_015_000)).toBe(15_000);
    expect(recordingElapsedMs({ ...baseRecording, startedAt: 0 }, 5_000)).toBe(5_000);
    expect(recordingElapsedMs({ ...baseRecording, elapsedMs: 10_000, resumedAt: 0 }, 5_000)).toBe(15_000);

    // Corrupted startedAt falls back to banked (0 or valid elapsedMs) instead of NaN / Infinity.
    for (const badStartedAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1_000, undefined as unknown as number]) {
      expect(recordingElapsedMs({ ...baseRecording, startedAt: badStartedAt }, 1_015_000)).toBe(0);
      expect(recordingElapsedMs({ ...baseRecording, startedAt: badStartedAt, elapsedMs: 9_000 }, 1_015_000)).toBe(9_000);
    }

    // Corrupted resumedAt falls back to valid startedAt, or to banked if startedAt is also invalid.
    for (const badResumedAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -50]) {
      expect(recordingElapsedMs({ ...baseRecording, elapsedMs: 4_000, resumedAt: badResumedAt }, 1_006_000)).toBe(10_000);
      expect(recordingElapsedMs({ ...baseRecording, startedAt: Number.NaN, elapsedMs: 4_000, resumedAt: badResumedAt }, 1_006_000)).toBe(4_000);
    }

    // Corrupted elapsedMs clamps banked to 0.
    for (const badElapsed of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100]) {
      expect(recordingElapsedMs({ ...baseRecording, elapsedMs: badElapsed, paused: true }, 1_015_000)).toBe(0);
      expect(recordingElapsedMs({ ...baseRecording, elapsedMs: badElapsed }, 1_015_000)).toBe(15_000);
    }

    // Corrupted nowMs returns banked instead of NaN / Infinity.
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1015000' as unknown as number]) {
      expect(recordingElapsedMs(baseRecording, badNow)).toBe(0);
      expect(recordingElapsedMs({ ...baseRecording, elapsedMs: 7_500 }, badNow)).toBe(7_500);
    }

    // Overflowing banked + delta falls back cleanly to finite banked.
    expect(recordingElapsedMs({ ...baseRecording, startedAt: 0, elapsedMs: Number.MAX_VALUE }, Number.MAX_VALUE)).toBe(Number.MAX_VALUE);
  });
});

describe('parseLost and readLost hardening (#10190)', () => {
  const validLostMsg = {
    type: 'lost',
    reason: 'tab_closed',
    meetingId: 'm-123',
    title: 'Họp giao ban tuần',
    uploaded: true,
  };
  const validLostStored = {
    meetingId: 'm-123',
    title: 'Họp giao ban tuần',
    reason: 'tab_closed',
    at: 1_700_000_000_000,
    uploaded: false,
    orgId: 'org-1',
    address: 'https://api.ludy.vn',
    tokenId: 'tok-1',
  };

  it('sanitizes control/bidi chars, repairs lone surrogates, and bounds titles to 200 code points without splitting emoji pairs', () => {
    const emojiBoundary = `${'A'.repeat(199)}\uD83D\uDE80tail`;
    const parsedMsg = parseLost({ ...validLostMsg, title: emojiBoundary });
    expect(parsedMsg?.title).toBe(`${'A'.repeat(199)}\uD83D\uDE80`);
    expect(Array.from(parsedMsg!.title)).toHaveLength(200);
    expect(parsedMsg!.title.isWellFormed()).toBe(true);

    const parsedStored = readLost({ ...validLostStored, title: emojiBoundary });
    expect(parsedStored?.title).toBe(`${'A'.repeat(199)}\uD83D\uDE80`);
    expect(Array.from(parsedStored!.title)).toHaveLength(200);
    expect(parsedStored!.title.isWellFormed()).toBe(true);

    const dirtyTitle = '\u202E\u0000Họp\u001f\t\r\n \u2066khách hàng\u2069\u007f\u200E\u200F\u061C\u202C';
    expect(parseLost({ ...validLostMsg, title: dirtyTitle })?.title).toBe('Họp khách hàng');
    expect(readLost({ ...validLostStored, title: dirtyTitle })?.title).toBe('Họp khách hàng');

    const loneSurrogate = 'Sprint \uD800 Review';
    expect(parseLost({ ...validLostMsg, title: loneSurrogate })?.title.isWellFormed()).toBe(true);
    expect(readLost({ ...validLostStored, title: loneSurrogate })?.title.isWellFormed()).toBe(true);

    // Normal Vietnamese + ZWJ emoji titles stay byte-for-byte intact.
    const normalTitle = 'Họp tổng kết Q4 👩‍💻';
    expect(parseLost({ ...validLostMsg, title: normalTitle })?.title).toBe(normalTitle);
    expect(readLost({ ...validLostStored, title: normalTitle })?.title).toBe(normalTitle);
  });

  it('rejects empty, whitespace-only, or control/bidi meetingId in parseLost and readLost, and negative at in readLost', () => {
    for (const badId of ['', '   ', 'm\n1', 'm\r1', 'm\t1', 'm\u00001', 'm\u007f1', 'm\u202E1', 'm\u20661']) {
      expect(parseLost({ ...validLostMsg, meetingId: badId }), JSON.stringify(badId)).toBeNull();
      expect(readLost({ ...validLostStored, meetingId: badId }), JSON.stringify(badId)).toBeNull();
    }
    for (const badAt of [-1, -100_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(readLost({ ...validLostStored, at: badAt }), String(badAt)).toBeNull();
    }
    expect(readLost({ ...validLostStored, at: 0 })?.at).toBe(0);
    expect(parseLost([])).toBeNull();
    expect(readLost([])).toBeNull();
  });

  it('normalizes valid optional scope fields and drops malformed orgId, address, and tokenId in readLost', () => {
    expect(
      readLost({
        ...validLostStored,
        orgId: '  org-1  ',
        address: 'HTTPS://API.LUDY.VN',
        tokenId: '  tok-1  ',
      }),
    ).toEqual({
      meetingId: 'm-123',
      title: 'Họp giao ban tuần',
      reason: 'tab_closed',
      at: 1_700_000_000_000,
      uploaded: false,
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    });

    expect(readLost({ ...validLostStored, address: 'http://localhost:3000' })?.address).toBe('http://localhost:3000');
    expect(readLost({ ...validLostStored, address: 'http://127.0.0.1:4173' })?.address).toBe('http://127.0.0.1:4173');

    const dropped = readLost({
      ...validLostStored,
      orgId: '   ',
      address: 'http://evil.example',
      tokenId: 'tok\n1',
    });
    expect(dropped).toEqual({
      meetingId: 'm-123',
      title: 'Họp giao ban tuần',
      reason: 'tab_closed',
      at: 1_700_000_000_000,
      uploaded: false,
    });

    for (const badAddr of [
      '',
      '   ',
      'api.ludy.vn',
      'http://evil.example',
      'https://user:pass@api.ludy.vn',
      'https://api.ludy.vn/path',
      'https://api.ludy.vn?x=1',
      'https://api.ludy.vn#frag',
      'javascript:alert(1)',
      'https://api.ludy.vn\r\n',
    ]) {
      expect(readLost({ ...validLostStored, address: badAddr }), badAddr).not.toHaveProperty('address');
    }
  });
});

describe('tabAddress and parseStartRequest hardening (#10190)', () => {
  it('rejects ASCII control and Unicode bidi characters in tabAddress before URL parsing', () => {
    expect(tabAddress('https://meet.google.com/abc-defg-hij?authuser=0#top')).toBe('https://meet.google.com/abc-defg-hij');
    for (const badUrl of [
      'https://meet.google.com/abc\rdef',
      'https://meet.google.com/abc\ndef',
      'https://meet.google.com/\tabc',
      'https://meet.google.com/abc\u0000',
      'https://meet.google.com/abc\u007f',
      'https://meet.google.com/\u202Eabc',
      'https://meet.google.com/\u2066abc\u2069',
      'https://meet.google.com/\u200Eabc',
      'https://meet.google.com/\u061Cabc',
    ]) {
      expect(tabAddress(badUrl), JSON.stringify(badUrl)).toBeUndefined();
      expect(parseStartRequest({ ...request, joinUrl: badUrl })).toEqual(request);
    }
  });

  it('rejects whitespace-only and control/bidi streamId, sanitizes title, and keeps consentAgreed: false pass-through', () => {
    // background.ts maps consentAgreed: false through consentBlocker -> keep boolean pass-through intact.
    expect(parseStartRequest({ ...request, consentAgreed: false })).toEqual({ ...request, consentAgreed: false });
    expect(parseStartRequest({ ...request, title: '   ' })).toEqual({ ...request, title: '   ' });

    for (const badStreamId of ['', '   ', 'abc\n', 'abc\r', 'abc\t', 'abc\u0000', 'abc\u007f', 'abc\u202E']) {
      expect(parseStartRequest({ ...request, streamId: badStreamId }), JSON.stringify(badStreamId)).toBeNull();
    }

    const normalTitle = 'Họp khách hàng VIP 👩‍💻';
    expect(parseStartRequest({ ...request, title: normalTitle })?.title).toBe(normalTitle);
    expect(parseStartRequest({ ...request, title: '\u202E\u0000Họp\r\n \u2066tuần\u2069\u007f' })?.title).toBe('Họp tuần');

    const emojiBoundary = `${'B'.repeat(199)}\uD83D\uDE80extra`;
    const bounded = parseStartRequest({ ...request, title: emojiBoundary });
    expect(bounded?.title).toBe(`${'B'.repeat(199)}\uD83D\uDE80`);
    expect(Array.from(bounded!.title)).toHaveLength(200);
    expect(bounded!.title.isWellFormed()).toBe(true);
  });
});

describe('parseCaptureStart trust boundary (#10190)', () => {
  it('accepts valid https, localhost, and 127.0.0.1 origins and normalizes origin casing', () => {
    expect(parseCaptureStart({ ...command, address: 'HTTPS://API.LUDY.VN' })?.address).toBe('https://api.ludy.vn');
    expect(parseCaptureStart({ ...command, address: 'http://localhost:3000' })?.address).toBe('http://localhost:3000');
    expect(parseCaptureStart({ ...command, address: 'http://127.0.0.1:4173' })?.address).toBe('http://127.0.0.1:4173');
  });

  it('requires consentAgreed === true and clean non-empty token, orgId, and explicit-scheme origin address', () => {
    expect(parseCaptureStart({ ...command, consentAgreed: false })).toBeNull();

    for (const badToken of ['', '   ', 'crx_\n', 'crx_\r', 'crx_\t', 'crx_\u0000', 'crx_\u202E']) {
      expect(parseCaptureStart({ ...command, token: badToken }), JSON.stringify(badToken)).toBeNull();
    }
    for (const badOrgId of ['', '   ', 'org\n1', 'org\r1', 'org\t1', 'org\u00001', 'org\u20661']) {
      expect(parseCaptureStart({ ...command, orgId: badOrgId }), JSON.stringify(badOrgId)).toBeNull();
    }
    for (const badAddress of [
      '',
      '   ',
      'api.ludy.vn',
      'http://evil.example',
      'http://127.0.0.2:3000',
      'https://user:pass@api.ludy.vn',
      'https://@api.ludy.vn',
      'javascript:alert(1)',
      'chrome-extension://abc',
      'https://api.ludy.vn/path',
      'https://api.ludy.vn/',
      'https://api.ludy.vn/a/..',
      'https://api.ludy.vn?x=1',
      'https://api.ludy.vn#frag',
      'https://api.ludy.vn\\path',
      'https://api.ludy.vn\r\n',
      'https://api.\tludy.vn',
      'https://\u202Eapi.ludy.vn',
      'https://*.ludy.vn',
    ]) {
      expect(parseCaptureStart({ ...command, address: badAddress }), JSON.stringify(badAddress)).toBeNull();
    }
  });
});

describe('readPendingScope tenant-binding hardening (#10190)', () => {
  it('validates orgId, normalizes explicit-scheme origin address, and keeps clean optional tokenId', () => {
    expect(readPendingScope({ orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' })).toEqual({
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    });
    expect(readPendingScope({ orgId: '  org-1  ', address: 'HTTPS://API.LUDY.VN:443' })).toEqual({
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
    });
    expect(readPendingScope({ orgId: 'org-1', address: 'http://localhost:3000' })).toEqual({
      orgId: 'org-1',
      address: 'http://localhost:3000',
    });
    expect(readPendingScope({ orgId: 'org-1', address: 'http://127.0.0.1:4173' })).toEqual({
      orgId: 'org-1',
      address: 'http://127.0.0.1:4173',
    });
  });

  it('rejects malformed orgId or address and drops malformed optional tokenId', () => {
    expect(readPendingScope(null)).toBeNull();
    expect(readPendingScope([])).toBeNull();

    for (const badOrgId of ['', '   ', 'org\n1', 'org\t1', 'org\u00001', 'org\u202E1', 42]) {
      expect(readPendingScope({ orgId: badOrgId, address: 'https://api.ludy.vn' }), JSON.stringify(badOrgId)).toBeNull();
    }
    for (const badAddress of [
      '',
      '   ',
      'api.ludy.vn',
      'http://evil.example',
      'https://user:pass@api.ludy.vn',
      'https://api.ludy.vn/api',
      'https://api.ludy.vn?a=1',
      'https://api.ludy.vn#top',
      'javascript:alert(1)',
      'https://api.ludy.vn\n',
      'https://\u202Eapi.ludy.vn',
    ]) {
      expect(readPendingScope({ orgId: 'org-1', address: badAddress }), JSON.stringify(badAddress)).toBeNull();
    }

    for (const badTokenId of ['', '   ', 'tok\n1', 'tok\t1', 'tok\u00001', 'tok\u202E1', 99]) {
      expect(readPendingScope({ orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: badTokenId }), JSON.stringify(badTokenId)).toEqual({
        orgId: 'org-1',
        address: 'https://api.ludy.vn',
      });
    }
  });
});
