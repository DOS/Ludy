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
