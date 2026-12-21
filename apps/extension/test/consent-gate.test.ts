// SPDX-License-Identifier: AGPL-3.0-only
// Recording cannot start without the consent step: the gate refuses before any device is opened or any meeting created.
import { describe, expect, it, vi } from 'vitest';
import { CONSENT_METHODS as CONTRACT_METHODS, IMPORT_ONLY_CONSENT_METHODS } from '@ludy/kernel-contract';
import { RECORDING_NOTICE } from '@ludy/meeting-recorder';
import { LudyError } from '../src/api.ts';
import {
  consentBlocker,
  CONSENT_METHODS,
  DEFAULT_STANDARD_CONSENT_METHOD,
  isWrittenConsentMethod,
  resolveStartConsent,
  startFormBlocker,
  WRITTEN_CONSENT_METHODS,
  type ConsentInput,
} from '../src/consent.ts';
import { startCapture, type CaptureDeps } from '../src/capture-run.ts';

const ok = { title: 'Họp tuần', consentMethod: 'told_at_start', consentAgreed: true };

describe('consent gate', () => {
  it('lets a named meeting with a method and a confirmation start', () => {
    expect(consentBlocker(ok)).toBeNull();
  });

  it.each([
    ['no title', { ...ok, title: '   ' }, 'title'],
    ['no method', { ...ok, consentMethod: '' }, 'consentMethod'],
    ['an unknown method', { ...ok, consentMethod: 'verbally' }, 'consentMethod'],
    ['no confirmation', { ...ok, consentAgreed: false }, 'consentAgreed'],
  ])('blocks %s', (_name, input, expected) => {
    expect(consentBlocker(input)).toBe(expected);
  });

  it('offers exactly the methods the kernel knows, except the ones only an import may use', () => {
    // An extension recording is live: the platform's own notice (`platform_notice`, C1 #3173) belongs to an import of a finished recording, so it is excluded on purpose.
    expect(IMPORT_ONLY_CONSENT_METHODS).toEqual(['platform_notice']);
    expect([...CONSENT_METHODS]).toEqual(CONTRACT_METHODS.filter((m) => !IMPORT_ONLY_CONSENT_METHODS.includes(m)));
    expect([...CONSENT_METHODS]).not.toContain('platform_notice');
    expect(consentBlocker({ ...ok, consentMethod: 'platform_notice' })).toBe('consentMethod');
  });

  it('startCapture opens no device, store or meeting without the consent', async () => {
    const deps = {
      store: { list: vi.fn(), put: vi.fn(), append: vi.fn(), chunks: vi.fn(), remove: vi.fn() },
      client: vi.fn(),
      getTabStream: vi.fn(),
      getMicStream: vi.fn(),
      now: () => 0,
    } satisfies CaptureDeps;
    const params = { address: 'https://app.ludy.vn', token: 'crx_x', orgId: 'o', uploads: 'direct', title: 'Họp', consentMethod: 'told_at_start', consentAgreed: false, keepVideo: false, liveNotes: false, streamId: 's' } as const;
    expect(await startCapture(params, deps)).toEqual({ ok: false, reason: 'consentAgreed' });
    expect(deps.getTabStream).not.toHaveBeenCalled();
    expect(deps.getMicStream).not.toHaveBeenCalled();
    expect(deps.store.list).not.toHaveBeenCalled();
    expect(deps.client).not.toHaveBeenCalled();
  });

  it('allows 1-click start in standard orgs while enforcing written consent in strict orgs (#9906)', () => {
    expect(DEFAULT_STANDARD_CONSENT_METHOD).toBe('told_at_start');
    expect([...WRITTEN_CONSENT_METHODS]).toEqual(['in_invite', 'in_writing', 'in_call_chat']);
    expect(isWrittenConsentMethod('told_at_start')).toBe(false);
    expect(isWrittenConsentMethod('in_call_chat')).toBe(true);

    // Standard org: only title is required; consent resolves to told_at_start + agreed.
    expect(startFormBlocker({ title: '  ', consentMethod: '', consentAgreed: false }, false)).toBe('title');
    expect(startFormBlocker({ title: 'Họp tuần', consentMethod: '', consentAgreed: false }, false)).toBeNull();
    expect(resolveStartConsent({ title: 'Họp tuần', consentMethod: '', consentAgreed: false }, false)).toEqual({
      title: 'Họp tuần',
      consentMethod: 'told_at_start',
      consentAgreed: true,
    });

    // Strict org: told_at_start is rejected fail-closed; written method + confirmation checkbox required.
    expect(startFormBlocker({ title: 'Họp tuần', consentMethod: '', consentAgreed: false }, true)).toBe('consentMethod');
    expect(startFormBlocker({ title: 'Họp tuần', consentMethod: 'told_at_start', consentAgreed: true }, true)).toBe('consentMethod');
    expect(startFormBlocker({ title: 'Họp tuần', consentMethod: 'in_call_chat', consentAgreed: false }, true)).toBe('consentAgreed');
    expect(startFormBlocker({ title: 'Họp tuần', consentMethod: 'in_call_chat', consentAgreed: true }, true)).toBeNull();
  });

  it('fails closed to strict written consent when strictOrg is not explicitly false (#10337)', () => {
    const nonFalseStrictFlags: unknown[] = [true, undefined, null, 0, '', Number.NaN, {}];
    for (const flag of nonFalseStrictFlags) {
      const strictFlag = flag as boolean;
      expect(resolveStartConsent({ title: 'Họp tuần', consentMethod: '', consentAgreed: false }, strictFlag)).toEqual({
        title: 'Họp tuần',
        consentMethod: '',
        consentAgreed: false,
      });
      expect(startFormBlocker({ title: 'Họp tuần', consentMethod: '', consentAgreed: false }, strictFlag)).toBe('consentMethod');
      expect(resolveStartConsent({ title: 'Họp tuần', consentMethod: 'told_at_start', consentAgreed: true }, strictFlag)).toEqual({
        title: 'Họp tuần',
        consentMethod: '',
        consentAgreed: true,
      });
      expect(startFormBlocker({ title: 'Họp tuần', consentMethod: 'told_at_start', consentAgreed: true }, strictFlag)).toBe('consentMethod');
      expect(startFormBlocker({ title: 'Họp tuần', consentMethod: 'in_call_chat', consentAgreed: true }, strictFlag)).toBeNull();
    }
  });

  it('rejects truthy non-boolean consentAgreed values in consentBlocker and resolveStartConsent (#10337)', () => {
    const truthyNonBooleans: unknown[] = ['false', 'true', 1, {}, ['true']];
    for (const badAgreed of truthyNonBooleans) {
      const agreed = badAgreed as boolean;
      expect(consentBlocker({ title: 'Họp tuần', consentMethod: 'told_at_start', consentAgreed: agreed })).toBe('consentAgreed');
      expect(resolveStartConsent({ title: 'Họp tuần', consentMethod: 'in_call_chat', consentAgreed: agreed }, true)).toEqual({
        title: 'Họp tuần',
        consentMethod: 'in_call_chat',
        consentAgreed: false,
      });
      expect(startFormBlocker({ title: 'Họp tuần', consentMethod: 'in_call_chat', consentAgreed: agreed }, true)).toBe('consentAgreed');
      expect(startFormBlocker({ title: 'Họp tuần', consentMethod: 'in_call_chat', consentAgreed: agreed }, undefined as unknown as boolean)).toBe('consentAgreed');
    }
  });

  it('rejects invisible, zero-width, bidi, and control-only meeting titles (#10337)', () => {
    const blankTitles = [
      '\u200B',
      '\u200C\u200D',
      '\u202E\uFEFF',
      '\u0000',
      '\u200B\u202E\u0000\uFEFF',
      '\u001F\u007F\u0085\u009F',
      ' \u200B \t\u2066\u2069\r\n ',
    ];
    for (const title of blankTitles) {
      expect(consentBlocker({ ...ok, title })).toBe('title');
      expect(startFormBlocker({ title, consentMethod: '', consentAgreed: false }, false)).toBe('title');
      expect(startFormBlocker({ title, consentMethod: 'in_call_chat', consentAgreed: true }, true)).toBe('title');
    }
    expect(consentBlocker({ ...ok, title: '  Họp giao ban tuần 12  ' })).toBeNull();
  });

  it('guards null, non-object, prototype-inherited, and non-string runtime inputs without throwing (#10337)', () => {
    const malformedInputs: unknown[] = [null, undefined, 'Họp tuần', 123, true, []];
    for (const raw of malformedInputs) {
      const badInput = raw as ConsentInput;
      expect(consentBlocker(badInput)).toBe('title');
      expect(resolveStartConsent(badInput, false)).toEqual({ title: '', consentMethod: '', consentAgreed: false });
      expect(resolveStartConsent(badInput, true)).toEqual({ title: '', consentMethod: '', consentAgreed: false });
      expect(startFormBlocker(badInput, false)).toBe('title');
      expect(startFormBlocker(badInput, true)).toBe('title');
    }

    const nonStrings: unknown[] = [null, undefined, 123, {}, ['in_call_chat']];
    for (const badField of nonStrings) {
      expect(consentBlocker({ title: badField as string, consentMethod: 'told_at_start', consentAgreed: true })).toBe('title');
      expect(resolveStartConsent({ title: badField as string, consentMethod: 'in_call_chat', consentAgreed: true }, true)).toEqual({
        title: '',
        consentMethod: 'in_call_chat',
        consentAgreed: true,
      });
      expect(startFormBlocker({ title: badField as string, consentMethod: 'in_call_chat', consentAgreed: true }, false)).toBe('title');
      expect(startFormBlocker({ title: badField as string, consentMethod: 'in_call_chat', consentAgreed: true }, true)).toBe('title');

      expect(consentBlocker({ title: 'Họp tuần', consentMethod: badField as string, consentAgreed: true })).toBe('consentMethod');
      expect(resolveStartConsent({ title: 'Họp tuần', consentMethod: badField as string, consentAgreed: true }, true)).toEqual({
        title: 'Họp tuần',
        consentMethod: '',
        consentAgreed: true,
      });
      expect(startFormBlocker({ title: 'Họp tuần', consentMethod: badField as string, consentAgreed: true }, true)).toBe('consentMethod');
    }

    const inherited = Object.create(ok) as ConsentInput;
    expect(consentBlocker(inherited)).toBe('title');
    expect(startFormBlocker(inherited, true)).toBe('title');

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, ok) as unknown as ConsentInput;
    expect(consentBlocker(nullProto)).toBeNull();
  });

  it('rejects lone surrogates, line separators, variation selectors, invisible fillers, and Unicode Tags (#11188)', () => {
    const invisibleTitles = [
      '\uD800',
      '\uDC00',
      '\uDC00\uD800',
      ' \uD800 \uDC00 ',
      '\u2028',
      '\u2029',
      '\u2028\u2029',
      '\uFE00',
      '\uFE0F',
      '\u{E0100}',
      '\u{E01EF}',
      '\u034F',
      '\u115F',
      '\u1160',
      '\u180B\u180C\u180D\u180E\u180F',
      '\u2800',
      '\u3164',
      '\uFFA0',
      '\u{E0000}\u{E0001}\u{E0041}\u{E007F}',
      '\u034F\u115F\u1160\u180B\u180E\u2028\u2029\u2800\u3164\uFE0F\uFFA0\u{E0001}\u{E007F}\u{E0100}\uD800 \uDC00',
    ];
    for (const title of invisibleTitles) {
      expect(consentBlocker({ ...ok, title })).toBe('title');
      expect(startFormBlocker({ title, consentMethod: '', consentAgreed: false }, false)).toBe('title');
      expect(startFormBlocker({ title, consentMethod: 'in_call_chat', consentAgreed: true }, true)).toBe('title');
    }

    // Valid Vietnamese NFD, astral emoji surrogate pairs, and visible symbols with variation selectors still pass.
    expect(consentBlocker({ ...ok, title: 'Ho\u0323p tua\u0302\u0300n' })).toBeNull();
    expect(startFormBlocker({ title: 'Ho\u0323p tua\u0302\u0300n', consentMethod: '', consentAgreed: false }, false)).toBeNull();
    expect(consentBlocker({ ...ok, title: '😀' })).toBeNull();
    expect(consentBlocker({ ...ok, title: 'Họp \u2600\uFE0F' })).toBeNull();
  });

  it('fails closed without throwing on throwing getters and hostile or revoked proxies (#11188)', () => {
    const throwingTitle = {
      get title(): string {
        throw new Error('title getter boom');
      },
      consentMethod: 'in_call_chat',
      consentAgreed: true,
    } as unknown as ConsentInput;
    expect(consentBlocker(throwingTitle)).toBe('title');
    expect(startFormBlocker(throwingTitle, false)).toBe('title');
    expect(startFormBlocker(throwingTitle, true)).toBe('title');
    expect(resolveStartConsent(throwingTitle, true)).toEqual({
      title: '',
      consentMethod: 'in_call_chat',
      consentAgreed: true,
    });

    const throwingMethod = {
      title: 'Họp tuần',
      get consentMethod(): string {
        throw new Error('method getter boom');
      },
      consentAgreed: true,
    } as unknown as ConsentInput;
    expect(consentBlocker(throwingMethod)).toBe('consentMethod');
    expect(startFormBlocker(throwingMethod, true)).toBe('consentMethod');
    expect(resolveStartConsent(throwingMethod, true)).toEqual({
      title: 'Họp tuần',
      consentMethod: '',
      consentAgreed: true,
    });

    const throwingAgreed = {
      title: 'Họp tuần',
      consentMethod: 'in_call_chat',
      get consentAgreed(): boolean {
        throw new Error('agreed getter boom');
      },
    } as unknown as ConsentInput;
    expect(consentBlocker(throwingAgreed)).toBe('consentAgreed');
    expect(startFormBlocker(throwingAgreed, true)).toBe('consentAgreed');
    expect(resolveStartConsent(throwingAgreed, true)).toEqual({
      title: 'Họp tuần',
      consentMethod: 'in_call_chat',
      consentAgreed: false,
    });

    const hostileProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('proxy descriptor boom');
        },
        get() {
          throw new Error('proxy get boom');
        },
      },
    ) as unknown as ConsentInput;
    expect(consentBlocker(hostileProxy)).toBe('title');
    expect(startFormBlocker(hostileProxy, false)).toBe('title');
    expect(startFormBlocker(hostileProxy, true)).toBe('title');
    expect(resolveStartConsent(hostileProxy, true)).toEqual({
      title: '',
      consentMethod: '',
      consentAgreed: false,
    });

    const { proxy: revokedProxy, revoke } = Proxy.revocable(ok, {});
    revoke();
    expect(consentBlocker(revokedProxy)).toBe('title');
    expect(startFormBlocker(revokedProxy, false)).toBe('title');
    expect(startFormBlocker(revokedProxy, true)).toBe('title');
    expect(resolveStartConsent(revokedProxy, true)).toEqual({
      title: '',
      consentMethod: '',
      consentAgreed: false,
    });
  });

  it('startCapture sends consentNoticeVersion and fails closed with consentPolicy on 422 CONSENT_METHOD_NOT_ALLOWED (#9906)', async () => {
    const tabTrackStop = vi.fn();
    const micTrackStop = vi.fn();
    class FakeRecorder {
      static isTypeSupported = () => true;
    }
    class FakeStream {
      tracks: Array<{ stop: () => void }>;
      constructor(tracks: Array<{ stop: () => void }> = [{ stop() {} }]) {
        this.tracks = tracks;
      }
      getTracks = () => this.tracks;
      getAudioTracks = () => this.tracks;
      getVideoTracks = () => [];
    }
    class FakeAudioContext {
      destination = {};
      createMediaStreamDestination = () => ({ stream: new FakeStream() });
      createMediaStreamSource = () => ({ connect() {} });
      close = () => Promise.resolve();
    }
    const createMeeting = vi.fn(async () => {
      throw new LudyError('CONSENT_METHOD_NOT_ALLOWED', 422, 'written only');
    });
    const deps = {
      store: { list: vi.fn(async () => []), put: vi.fn(), append: vi.fn(), chunks: vi.fn(), remove: vi.fn() },
      client: vi.fn(() => ({ createMeeting }) as unknown as ReturnType<CaptureDeps['client']>),
      getTabStream: vi.fn(async () => new FakeStream([{ stop: tabTrackStop }]) as unknown as MediaStream),
      getMicStream: vi.fn(async () => new FakeStream([{ stop: micTrackStop }]) as unknown as MediaStream),
      now: () => 0,
    } satisfies CaptureDeps;
    const params = {
      address: 'https://api.ludy.vn',
      token: 'crx_x',
      orgId: 'org1',
      uploads: 'direct',
      title: 'Họp nghiêm',
      consentMethod: 'told_at_start',
      consentAgreed: true,
      keepVideo: false,
      liveNotes: false,
      streamId: 'stream-1',
    } as const;

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    vi.stubGlobal('AudioContext', FakeAudioContext);
    try {
      const reply = await startCapture(params, deps);
      expect(reply).toEqual({ ok: false, reason: 'consentPolicy' });
      expect(createMeeting).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Họp nghiêm',
          consentMethod: 'told_at_start',
          consentNoticeVersion: RECORDING_NOTICE.version,
        }),
      );
      expect(tabTrackStop).toHaveBeenCalledTimes(1);
      expect(micTrackStop).toHaveBeenCalledTimes(1);
      expect(deps.store.put).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
