// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for messages.ts and features.ts hardening (#11522):
// throwing getters / revoked Proxies, invisible Unicode fillers, interior whitespace hygiene,
// canonical lowercase UUIDs, bounded title scanning, and O(1) bounded scope scanning.
import { describe, expect, it } from 'vitest';
import { visibleFeatures, type Me } from '../src/features.ts';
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

const baseRequest = {
  title: 'Họp tuần',
  consentMethod: 'told_at_start',
  consentAgreed: true,
  keepVideo: false,
  liveNotes: false,
  streamId: 'stream-1',
};

const baseCommand = {
  target: 'offscreen',
  type: 'capture-start',
  address: 'https://app.ludy.vn',
  token: 'crx_tok_1',
  orgId: 'org-1',
  uploads: 'direct',
  ...baseRequest,
};

const baseLostMsg = {
  type: 'lost',
  reason: 'tab_closed',
  meetingId: 'm-123',
  title: 'Họp giao ban',
  uploaded: true,
};

const baseLostStored = {
  meetingId: 'm-123',
  title: 'Họp giao ban',
  reason: 'tab_closed',
  at: 1_700_000_000_000,
  uploaded: false,
  orgId: 'org-1',
  address: 'https://api.ludy.vn',
  tokenId: 'tok-1',
};

const baseRecording: RecordingState = {
  meetingId: 'm-1',
  title: 'Họp tuần',
  startedAt: 1_000_000,
  keepVideo: false,
  micMissing: false,
};

function withThrowingGetter<T extends object>(base: T, key: string): T {
  const clone = { ...base };
  Object.defineProperty(clone, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom:${key}`);
    },
  });
  return clone;
}

describe('messages.ts getter-safe and Proxy-safe fail-closed guards (#11522)', () => {
  it('fails closed on revoked Proxies and throwing getPrototypeOf traps across all parsers', () => {
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();

    const throwingProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proto trap exploded');
        },
      },
    );

    const throwingOwnPropProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('descriptor trap exploded');
        },
      },
    );

    for (const hostile of [revoked, throwingProtoProxy, throwingOwnPropProxy]) {
      expect(isOwnSender(hostile, 'ext-id')).toBe(false);
      expect(parseTick(hostile)).toBeNull();
      expect(parseStartRequest(hostile)).toBeNull();
      expect(parseCaptureStart(hostile)).toBeNull();
      expect(parseLost(hostile)).toBeNull();
      expect(readLost(hostile)).toBeNull();
      expect(readPendingScope(hostile)).toBeNull();
      expect(Object.is(recordingElapsedMs(hostile as unknown as RecordingState, 1_015_000), 0)).toBe(true);
    }
  });

  it('fails closed on throwing getters for required and optional properties without throwing', () => {
    expect(isOwnSender(withThrowingGetter({ id: 'ext-id' }, 'id'), 'ext-id')).toBe(false);

    expect(parseTick(withThrowingGetter({ type: 'tick', elapsedMs: 1_000 }, 'type'))).toBeNull();
    expect(parseTick(withThrowingGetter({ type: 'tick', elapsedMs: 1_000 }, 'elapsedMs'))).toBeNull();

    for (const requiredKey of ['title', 'consentMethod', 'consentAgreed', 'keepVideo', 'liveNotes', 'streamId']) {
      expect(parseStartRequest(withThrowingGetter(baseRequest, requiredKey)), requiredKey).toBeNull();
    }
    expect(parseStartRequest(withThrowingGetter(baseRequest, 'projectId'))).toEqual(baseRequest);
    expect(parseStartRequest(withThrowingGetter(baseRequest, 'joinUrl'))).toEqual(baseRequest);

    for (const requiredKey of ['target', 'type', 'address', 'token', 'orgId', 'uploads', 'streamId']) {
      expect(parseCaptureStart(withThrowingGetter(baseCommand, requiredKey)), requiredKey).toBeNull();
    }

    for (const requiredKey of ['type', 'reason', 'meetingId', 'title', 'uploaded']) {
      expect(parseLost(withThrowingGetter(baseLostMsg, requiredKey)), requiredKey).toBeNull();
    }

    for (const requiredKey of ['meetingId', 'title', 'reason', 'at', 'uploaded']) {
      expect(readLost(withThrowingGetter(baseLostStored, requiredKey)), requiredKey).toBeNull();
    }
    expect(readLost(withThrowingGetter(baseLostStored, 'orgId'))).not.toHaveProperty('orgId');
    expect(readLost(withThrowingGetter(baseLostStored, 'address'))).not.toHaveProperty('address');
    expect(readLost(withThrowingGetter(baseLostStored, 'tokenId'))).not.toHaveProperty('tokenId');

    expect(readPendingScope(withThrowingGetter({ orgId: 'org-1', address: 'https://api.ludy.vn' }, 'orgId'))).toBeNull();
    expect(readPendingScope(withThrowingGetter({ orgId: 'org-1', address: 'https://api.ludy.vn' }, 'address'))).toBeNull();
    expect(
      readPendingScope(withThrowingGetter({ orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: 'tok-1' }, 'tokenId')),
    ).toEqual({ orgId: 'org-1', address: 'https://api.ludy.vn' });

    expect(Object.is(recordingElapsedMs(withThrowingGetter(baseRecording, 'startedAt'), 1_015_000), 0)).toBe(true);
    expect(recordingElapsedMs(withThrowingGetter({ ...baseRecording, elapsedMs: 5_000 }, 'elapsedMs'), 1_015_000)).toBe(15_000);
    expect(recordingElapsedMs(withThrowingGetter({ ...baseRecording, elapsedMs: 5_000, paused: true }, 'startedAt'), 1_015_000)).toBe(5_000);
    expect(recordingElapsedMs(withThrowingGetter({ ...baseRecording, elapsedMs: 5_000 }, 'paused'), 1_015_000)).toBe(20_000);
    expect(recordingElapsedMs(withThrowingGetter({ ...baseRecording, elapsedMs: 5_000 }, 'resumedAt'), 1_015_000)).toBe(20_000);
  });
});

describe('messages.ts invisible Unicode filler parity (#11522)', () => {
  const invisibleFillers = ['\u034F', '\u115F', '\u1160', '\u2800', '\u3164', '\uFFA0'];

  it('rejects invisible fillers in IDs, tokens, consentMethod, origins, and tab URLs', () => {
    for (const ch of invisibleFillers) {
      const label = JSON.stringify(ch);
      expect(parseStartRequest({ ...baseRequest, streamId: `stream${ch}1` }), label).toBeNull();
      expect(parseStartRequest({ ...baseRequest, consentMethod: `told_at_start${ch}` }), label).toBeNull();
      expect(tabAddress(`https://meet.google.com/abc${ch}def`), label).toBeUndefined();
      expect(parseStartRequest({ ...baseRequest, joinUrl: `https://meet.google.com/abc${ch}def` }), label).toEqual(baseRequest);

      expect(parseCaptureStart({ ...baseCommand, token: `crx_${ch}t` }), label).toBeNull();
      expect(parseCaptureStart({ ...baseCommand, orgId: `org_${ch}1` }), label).toBeNull();
      expect(parseCaptureStart({ ...baseCommand, address: `https://api.ludy.vn${ch}` }), label).toBeNull();

      expect(parseLost({ ...baseLostMsg, meetingId: `m${ch}1` }), label).toBeNull();
      expect(readLost({ ...baseLostStored, meetingId: `m${ch}1` }), label).toBeNull();
      expect(readLost({ ...baseLostStored, orgId: `org${ch}1` }), label).not.toHaveProperty('orgId');
      expect(readLost({ ...baseLostStored, address: `https://api.ludy.vn${ch}` }), label).not.toHaveProperty('address');
      expect(readLost({ ...baseLostStored, tokenId: `tok${ch}1` }), label).not.toHaveProperty('tokenId');

      expect(readPendingScope({ orgId: `org${ch}1`, address: 'https://api.ludy.vn' }), label).toBeNull();
      expect(readPendingScope({ orgId: 'org-1', address: `https://api.ludy.vn${ch}` }), label).toBeNull();
      expect(readPendingScope({ orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: `tok${ch}1` }), label).toEqual({
        orgId: 'org-1',
        address: 'https://api.ludy.vn',
      });

      expect(isOwnSender({ id: `ext${ch}id` }, `ext${ch}id`), label).toBe(false);
    }
  });

  it('strips invisible fillers from titles while preserving spaces and emoji ZWJ sequences', () => {
    const dirtyTitle = `Họp${invisibleFillers.join('')} khách hàng 👩‍💻`;
    expect(parseStartRequest({ ...baseRequest, title: dirtyTitle })?.title).toBe('Họp khách hàng 👩‍💻');
    expect(parseCaptureStart({ ...baseCommand, title: dirtyTitle })?.title).toBe('Họp khách hàng 👩‍💻');
    expect(parseLost({ ...baseLostMsg, title: dirtyTitle })?.title).toBe('Họp khách hàng 👩‍💻');
    expect(readLost({ ...baseLostStored, title: dirtyTitle })?.title).toBe('Họp khách hàng 👩‍💻');

    expect(parseStartRequest({ ...baseRequest, title: invisibleFillers.join('') })?.title).toBe('');
    expect(parseStartRequest({ ...baseRequest, title: '   ' })?.title).toBe('   ');
  });
});

describe('messages.ts identifier hygiene and canonical UUID casing (#11522)', () => {
  it('rejects interior ASCII and Unicode whitespace in identifiers while keeping leading/trailing trim', () => {
    const interiorWhitespace = [' ', '\u00A0', '\u1680', '\u2002', '\u2003', '\u202F', '\u205F', '\u3000'];

    for (const ws of interiorWhitespace) {
      const label = JSON.stringify(ws);
      expect(parseStartRequest({ ...baseRequest, streamId: `stream${ws}1` }), label).toBeNull();
      expect(parseStartRequest({ ...baseRequest, streamId: `  stream${ws}1  ` }), label).toBeNull();
      expect(parseStartRequest({ ...baseRequest, consentMethod: `told${ws}at_start` }), label).toBeNull();
      expect(parseCaptureStart({ ...baseCommand, token: `crx${ws}tok` }), label).toBeNull();
      expect(parseCaptureStart({ ...baseCommand, orgId: `org${ws}1` }), label).toBeNull();
      expect(parseLost({ ...baseLostMsg, meetingId: `m${ws}1` }), label).toBeNull();
      expect(readLost({ ...baseLostStored, meetingId: `m${ws}1` }), label).toBeNull();
      expect(readLost({ ...baseLostStored, orgId: `org${ws}1` }), label).not.toHaveProperty('orgId');
      expect(readLost({ ...baseLostStored, tokenId: `tok${ws}1` }), label).not.toHaveProperty('tokenId');
      expect(readPendingScope({ orgId: `org${ws}1`, address: 'https://api.ludy.vn' }), label).toBeNull();
      expect(readPendingScope({ orgId: 'org-1', address: 'https://api.ludy.vn', tokenId: `tok${ws}1` }), label).toEqual({
        orgId: 'org-1',
        address: 'https://api.ludy.vn',
      });
      expect(isOwnSender({ id: `ext${ws}id` }, `ext${ws}id`), label).toBe(false);
    }

    // Leading/trailing whitespace trimming remains intact for trimmed identifier fields.
    expect(readLost({ ...baseLostStored, orgId: '  org-1  ', tokenId: '  tok-1  ' })).toMatchObject({
      orgId: 'org-1',
      tokenId: 'tok-1',
    });
    expect(readPendingScope({ orgId: '  org-1  ', address: 'https://api.ludy.vn', tokenId: '  tok-1  ' })).toEqual({
      orgId: 'org-1',
      address: 'https://api.ludy.vn',
      tokenId: 'tok-1',
    });
  });

  it('canonicalizes uppercase and mixed-case optional UUIDs to lowercase', () => {
    const upperProject = 'ABCDEF01-2345-4678-9ABC-DEF012345678';
    const mixedParty = 'FeDcBa98-7654-4321-8AbC-0123456789Ef';

    expect(parseStartRequest({ ...baseRequest, projectId: upperProject, partyId: mixedParty })).toEqual({
      ...baseRequest,
      projectId: upperProject.toLowerCase(),
      partyId: mixedParty.toLowerCase(),
    });

    expect(parseCaptureStart({ ...baseCommand, projectId: upperProject, partyId: mixedParty })).toEqual({
      ...baseCommand,
      projectId: upperProject.toLowerCase(),
      partyId: mixedParty.toLowerCase(),
    });
  });
});

describe('messages.ts bounded title scanning (#11522)', () => {
  it('truncates oversized 100 KB titles safely within 200 code points without splitting graphemes or surrogates', () => {
    const hugeAscii = 'A'.repeat(100_000);
    const parsedAscii = parseStartRequest({ ...baseRequest, title: hugeAscii });
    expect(parsedAscii?.title).toBe('A'.repeat(200));

    const hugeNfd = 'e\u0302\u0323'.repeat(40_000);
    const parsedNfd = parseStartRequest({ ...baseRequest, title: hugeNfd });
    expect(parsedNfd?.title).toBe('ệ'.repeat(200));
    expect(Array.from(parsedNfd!.title)).toHaveLength(200);
    expect(parsedNfd!.title.isWellFormed()).toBe(true);

    const hugeEmojiTail = `${'A'.repeat(197)}👩‍💻${'x'.repeat(100_000)}`;
    const parsedEmojiFit = parseLost({ ...baseLostMsg, title: hugeEmojiTail });
    expect(parsedEmojiFit?.title).toBe(`${'A'.repeat(197)}👩‍💻`);
    expect(parsedEmojiFit!.title.isWellFormed()).toBe(true);

    const hugeEmojiOverflow = `${'A'.repeat(198)}👩‍💻${'x'.repeat(100_000)}`;
    const parsedEmojiBackoff = readLost({ ...baseLostStored, title: hugeEmojiOverflow });
    expect(parsedEmojiBackoff?.title).toBe('A'.repeat(198));
    expect(parsedEmojiBackoff!.title.isWellFormed()).toBe(true);

    // Surrogate pair straddling the 4096 UTF-16 raw scan boundary stays well-formed.
    const boundarySurrogate = `${'\u200B'.repeat(4095)}\uD83D\uDE80tail`;
    const parsedBoundary = parseStartRequest({ ...baseRequest, title: boundarySurrogate });
    expect(parsedBoundary?.title).toBe('');
    expect(parsedBoundary!.title.isWellFormed()).toBe(true);

    // Oversized invisible-filler prefix stops within bounded raw window.
    const hugeFillers = `${'\u2800'.repeat(100_000)}Họp`;
    expect(parseStartRequest({ ...baseRequest, title: hugeFillers })?.title).toBe('');
  });
});

describe('features.ts bounded scope scanning (#11522)', () => {
  it('caps rawScopes scanning at 256 iterations on huge sparse arrays', () => {
    const sparseWithEarlyMatch: string[] = [];
    sparseWithEarlyMatch[2] = 'meetings';
    sparseWithEarlyMatch[10_000_000] = 'notes';
    expect(
      visibleFeatures({ scopes: sparseWithEarlyMatch, features: { meetings: true, notes: true } }).map((f) => f.id),
    ).toEqual(['meetings']);

    const sparsePastCap: string[] = [];
    sparsePastCap[255] = 'meetings';
    sparsePastCap[256] = 'notes';
    expect(
      visibleFeatures({ scopes: sparsePastCap, features: { meetings: true, notes: true } }).map((f) => f.id),
    ).toEqual(['meetings']);

    // Verify with a Proxy counter that iteration is strictly bounded to <= 256 slots on a 10M-length sparse array.
    let descriptorChecks = 0;
    const hugeSparse: string[] = [];
    hugeSparse[10_000_000] = 'meetings';
    const countedScopes = new Proxy(hugeSparse, {
      getOwnPropertyDescriptor(target, prop) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          descriptorChecks += 1;
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    expect(visibleFeatures({ scopes: countedScopes, features: { meetings: true } })).toEqual([]);
    expect(descriptorChecks).toBeLessThanOrEqual(256);
    expect(descriptorChecks).toBe(256);
  });

  it('fails closed on hostile Proxy scopes arrays with throwing length or element getters', () => {
    const throwingLengthScopes = new Proxy([] as string[], {
      get(target, prop, receiver) {
        if (prop === 'length') throw new Error('length trap exploded');
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(visibleFeatures({ scopes: throwingLengthScopes, features: { meetings: true } })).toEqual([]);

    const throwingElementScopes: string[] = [];
    Object.defineProperty(throwingElementScopes, 0, {
      enumerable: true,
      get() {
        throw new Error('element getter exploded');
      },
    });
    expect(visibleFeatures({ scopes: throwingElementScopes, features: { meetings: true } } as Pick<Me, 'scopes' | 'features'>)).toEqual([]);
  });
});
