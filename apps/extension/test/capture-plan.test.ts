// SPDX-License-Identifier: AGPL-3.0-only
// "Ghi cả video" is off by default; with it off no video is requested, recorded, stored or uploaded.
import type { RecordingKind } from '@ludy/meeting-recorder';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capturePlan, recorderMimeCandidates } from '../src/capture-plan.ts';

const supports = () => true;

describe('capture plan', () => {
  afterEach(() => {
    vi.doUnmock('@ludy/meeting-recorder');
    vi.resetModules();
  });

  it('with video off asks the tab for audio only and records, stores and uploads audio', () => {
    const plan = capturePlan({ streamId: 'abc', keepVideo: false, isTypeSupported: supports });
    expect(plan.tabConstraints.video).toBe(false);
    expect(plan.tabConstraints.audio.mandatory).toEqual({ chromeMediaSource: 'tab', chromeMediaSourceId: 'abc' });
    expect(plan.kind).toBe('audio');
    expect(plan.mimeType).toMatch(/^audio\//);
  });

  it('with video ticked asks the tab for its picture too and keeps a video recording', () => {
    const plan = capturePlan({ streamId: 'abc', keepVideo: true, isTypeSupported: supports });
    expect(plan.tabConstraints.video).toEqual({ mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: 'abc' } });
    expect(plan.kind).toBe('video');
    expect(plan.mimeType).toMatch(/^video\//);
  });

  it('never picks a video type for an audio recording, even when only video types are supported', () => {
    const plan = capturePlan({ streamId: 'x', keepVideo: false, isTypeSupported: (t) => t.startsWith('video/') });
    expect(plan.mimeType).toBeUndefined();
    expect(plan.kind).toBe('audio');
  });

  it('fails closed to audio-only when keepVideo is a non-boolean truthy or falsy value (#10354)', () => {
    const nonBooleanKeepVideoValues: unknown[] = [
      'false',
      'true',
      1,
      {},
      [],
      Symbol('video'),
      undefined,
      null,
      0,
      '',
      Number.NaN,
    ];
    for (const rawKeepVideo of nonBooleanKeepVideoValues) {
      const plan = capturePlan({
        streamId: 'stream-privacy',
        keepVideo: rawKeepVideo as boolean,
        isTypeSupported: supports,
      });
      expect(plan.kind).toBe('audio');
      expect(plan.tabConstraints.video).toBe(false);
      expect(plan.tabConstraints.audio).toEqual({
        mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: 'stream-privacy' },
      });
      expect(plan.mimeType).toMatch(/^audio\//);
      expect(plan.mimeCandidates.at(-1)).toBeUndefined();
      const definedCandidates = plan.mimeCandidates.slice(0, -1);
      expect(definedCandidates.length).toBeGreaterThan(0);
      for (const candidate of definedCandidates) {
        expect(typeof candidate).toBe('string');
        expect(candidate).toMatch(/^audio\//);
      }
    }
  });

  it('survives throwing, non-function, and non-boolean isTypeSupported probes (#10354)', () => {
    const partialThrowProbe = (type: string): boolean => {
      if (type === 'audio/webm;codecs=opus' || type === 'audio/ogg;codecs=opus') {
        throw new Error('codec probe failed');
      }
      if (type === 'audio/mp4;codecs=mp4a.40.2') {
        return 'true' as unknown as boolean;
      }
      return type === 'audio/webm' || type === 'audio/mp4';
    };

    expect(recorderMimeCandidates(partialThrowProbe, 'audio')).toEqual(['audio/webm', 'audio/mp4', undefined]);
    const partialPlan = capturePlan({ streamId: 'stream-partial', keepVideo: false, isTypeSupported: partialThrowProbe });
    expect(partialPlan.mimeType).toBe('audio/webm');
    expect(partialPlan.mimeCandidates).toEqual(['audio/webm', 'audio/mp4', undefined]);

    const alwaysThrowProbe = (): boolean => {
      throw new Error('MediaRecorder unavailable');
    };
    expect(recorderMimeCandidates(alwaysThrowProbe, 'video')).toEqual([undefined]);
    const thrownPlan = capturePlan({ streamId: 'stream-throw', keepVideo: true, isTypeSupported: alwaysThrowProbe });
    expect(thrownPlan.kind).toBe('video');
    expect(thrownPlan.mimeType).toBeUndefined();
    expect(thrownPlan.mimeCandidates).toEqual([undefined]);

    const nonFunctionProbes: unknown[] = [undefined, null, true, 'audio/webm', 1, {}];
    for (const badProbe of nonFunctionProbes) {
      const probe = badProbe as (type: string) => boolean;
      expect(recorderMimeCandidates(probe, 'audio')).toEqual([undefined]);
      expect(recorderMimeCandidates(probe, 'video')).toEqual([undefined]);
      const plan = capturePlan({ streamId: 'stream-bad-probe', keepVideo: false, isTypeSupported: probe });
      expect(plan.mimeType).toBeUndefined();
      expect(plan.mimeCandidates).toEqual([undefined]);
    }

    const truthyNonBooleanReturnValues: unknown[] = ['true', 1, {}, ['audio/webm']];
    for (const badReturn of truthyNonBooleanReturnValues) {
      const probe = (() => badReturn) as unknown as (type: string) => boolean;
      expect(recorderMimeCandidates(probe, 'audio')).toEqual([undefined]);
      expect(recorderMimeCandidates(probe, 'video')).toEqual([undefined]);
    }
  });

  it('validates streamId fail-closed with RangeError, preserves valid values verbatim, and allocates unaliased tabConstraints (#10354)', () => {
    const invalidStreamIds: unknown[] = [
      undefined,
      null,
      123,
      true,
      {},
      ['stream-1'],
      '',
      '   ',
      '\u00A0',
      '\t',
      '\n',
      '\r',
      '\0',
      'stream\0id',
      'stream\nid',
      'stream\rid',
      'stream\tid',
      'stream\x1fid',
      'stream\x7fid',
      '  tab-stream_01:abc/xyz  ',
    ];
    for (const badStreamId of invalidStreamIds) {
      expect(() =>
        capturePlan({ streamId: badStreamId as string, keepVideo: false, isTypeSupported: supports }),
      ).toThrow(RangeError);
    }

    const malformedInputs: unknown[] = [null, undefined, 'stream-1', 123, []];
    for (const badInput of malformedInputs) {
      expect(() => capturePlan(badInput as Parameters<typeof capturePlan>[0])).toThrow(RangeError);
    }

    const inheritedAll = Object.create({
      streamId: 'proto-stream',
      keepVideo: true,
      isTypeSupported: supports,
    }) as Parameters<typeof capturePlan>[0];
    expect(() => capturePlan(inheritedAll)).toThrow(RangeError);

    const inheritedFlags = Object.assign(
      Object.create({ keepVideo: true, isTypeSupported: supports }) as Record<string, unknown>,
      { streamId: 'own-stream' },
    ) as unknown as Parameters<typeof capturePlan>[0];
    const inheritedFlagsPlan = capturePlan(inheritedFlags);
    expect(inheritedFlagsPlan.kind).toBe('audio');
    expect(inheritedFlagsPlan.tabConstraints.video).toBe(false);
    expect(inheritedFlagsPlan.mimeType).toBeUndefined();
    expect(inheritedFlagsPlan.mimeCandidates).toEqual([undefined]);

    const nullProtoInput = Object.assign(Object.create(null) as Record<string, unknown>, {
      streamId: 'null-proto-stream',
      keepVideo: true,
      isTypeSupported: supports,
    }) as unknown as Parameters<typeof capturePlan>[0];
    const nullProtoPlan = capturePlan(nullProtoInput);
    expect(nullProtoPlan.kind).toBe('video');
    expect(nullProtoPlan.tabConstraints.audio).not.toBe(nullProtoPlan.tabConstraints.video);
    expect(nullProtoPlan.mimeType).toMatch(/^video\//);

    // Edge whitespace is now refused (#10982); an inner id with punctuation still comes back verbatim.
    const verbatimStreamId = 'tab-stream_01:abc/xyz';
    const videoPlan = capturePlan({ streamId: verbatimStreamId, keepVideo: true, isTypeSupported: supports });
    expect(videoPlan.tabConstraints.audio).toEqual({
      mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: verbatimStreamId },
    });
    expect(videoPlan.tabConstraints.video).toEqual({
      mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: verbatimStreamId },
    });
    expect(videoPlan.tabConstraints.video).not.toBe(false);
    expect(videoPlan.tabConstraints.audio).not.toBe(videoPlan.tabConstraints.video);

    if (videoPlan.tabConstraints.video !== false) {
      expect(videoPlan.tabConstraints.audio.mandatory).not.toBe(videoPlan.tabConstraints.video.mandatory);
      videoPlan.tabConstraints.audio.mandatory.chromeMediaSourceId = 'mutated-audio';
      expect(videoPlan.tabConstraints.video.mandatory.chromeMediaSourceId).toBe(verbatimStreamId);
    }
  });

  it('normalizes unknown runtime kind to audio-only and defends against cross-family or duplicate preferred MIME types (#10354)', async () => {
    const unknownKinds: unknown[] = ['VIDEO', 'screen', '', undefined, null, 1, {}];
    for (const rawKind of unknownKinds) {
      const candidates = recorderMimeCandidates(supports, rawKind as RecordingKind);
      expect(candidates.at(-1)).toBeUndefined();
      const defined = candidates.slice(0, -1);
      expect(defined.length).toBeGreaterThan(0);
      expect(new Set(defined).size).toBe(defined.length);
      for (const candidate of defined) {
        expect(candidate).toMatch(/^audio\//);
      }
    }

    const loadWithPreferred = async (mockPreferred: unknown, shouldThrow = false) => {
      vi.resetModules();
      vi.doMock('@ludy/meeting-recorder', () => ({
        pickRecorderMime: () => {
          if (shouldThrow) throw new Error('picker failed');
          return mockPreferred;
        },
      }));
      return import('../src/capture-plan.ts');
    };

    const crossFamilyAudio = await loadWithPreferred('video/webm;codecs=vp9,opus');
    const audioResult = crossFamilyAudio.recorderMimeCandidates(supports, 'audio');
    expect(audioResult.at(-1)).toBeUndefined();
    expect(audioResult.slice(0, -1).every((mime) => typeof mime === 'string' && mime.startsWith('audio/'))).toBe(true);
    expect(new Set(audioResult).size).toBe(audioResult.length);

    const crossFamilyVideo = await loadWithPreferred('audio/webm;codecs=opus');
    const videoResult = crossFamilyVideo.recorderMimeCandidates(supports, 'video');
    expect(videoResult.at(-1)).toBeUndefined();
    expect(videoResult.slice(0, -1).every((mime) => typeof mime === 'string' && mime.startsWith('video/'))).toBe(true);
    expect(new Set(videoResult).size).toBe(videoResult.length);

    const malformedPreferredValues: unknown[] = ['', 'audio/', 'audio/   ', 'audio/;codecs=opus', 'audio/webm\n', 123, null];
    for (const badPreferred of malformedPreferredValues) {
      const mod = await loadWithPreferred(badPreferred);
      const result = mod.recorderMimeCandidates((t) => t === 'audio/mp4', 'audio');
      expect(result).toEqual(['audio/mp4', undefined]);
    }

    const duplicatePreferred = await loadWithPreferred('audio/mp4');
    expect(duplicatePreferred.recorderMimeCandidates((t) => t === 'audio/webm' || t === 'audio/mp4', 'audio')).toEqual([
      'audio/mp4',
      'audio/webm',
      undefined,
    ]);

    const customSameFamily = await loadWithPreferred('audio/x-custom');
    expect(customSameFamily.recorderMimeCandidates((t) => t === 'audio/webm', 'audio')).toEqual([
      'audio/x-custom',
      'audio/webm',
      undefined,
    ]);

    const throwingPicker = await loadWithPreferred(undefined, true);
    expect(throwingPicker.recorderMimeCandidates((t) => t === 'audio/webm', 'audio')).toEqual([
      'audio/webm',
      undefined,
    ]);
  });
});
