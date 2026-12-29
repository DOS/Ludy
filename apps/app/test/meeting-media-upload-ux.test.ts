// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for #13870: real upload progress math, file validation, abort detection, byte formatting,
// and reusable Web Audio AnalyserNode lifecycle (fallback, suspended state, idempotent disconnect + close).
import { MAX_MEETING_AUDIO_BYTES, MAX_MEETING_VIDEO_BYTES } from '@ludy/kernel-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MEETING_AUDIO_ACCEPT,
  MEETING_VIDEO_ACCEPT,
  computeUploadProgress,
  formatUploadBytes,
  isMediaAlreadyRecorded,
  isMeetingUploadAborted,
  validateMeetingMediaFile,
} from '../src/lib/meeting-upload.ts';
import { isNetworkFailure } from '../src/lib/network-error.ts';
import { attachStreamAnalyser, prefersReducedMotion } from '../src/lib/meeting-recording-health.ts';

describe('computeUploadProgress (#13870)', () => {
  it('computes honest rounded byte-based percentages and clamps bounds', () => {
    expect(computeUploadProgress(0, 1000)).toEqual({ loaded: 0, total: 1000, percent: 0 });
    expect(computeUploadProgress(250, 1000)).toEqual({ loaded: 250, total: 1000, percent: 25 });
    expect(computeUploadProgress(500, 1000)).toEqual({ loaded: 500, total: 1000, percent: 50 });
    // Floors so 100% appears only once all bytes are sent.
    expect(computeUploadProgress(995, 1000)).toEqual({ loaded: 995, total: 1000, percent: 99 });
    expect(computeUploadProgress(1000, 1000)).toEqual({ loaded: 1000, total: 1000, percent: 100 });
    expect(computeUploadProgress(1500, 1000)).toEqual({ loaded: 1000, total: 1000, percent: 100 });
    expect(computeUploadProgress(-50, 1000)).toEqual({ loaded: 0, total: 1000, percent: 0 });
  });

  it('handles zero, negative, NaN, and infinite totals safely', () => {
    expect(computeUploadProgress(100, 0)).toEqual({ loaded: 0, total: 0, percent: 0 });
    expect(computeUploadProgress(100, -10)).toEqual({ loaded: 0, total: 0, percent: 0 });
    expect(computeUploadProgress(Number.NaN, 100)).toEqual({ loaded: 0, total: 100, percent: 0 });
    expect(computeUploadProgress(50, Number.POSITIVE_INFINITY)).toEqual({ loaded: 0, total: 0, percent: 0 });
  });
});

describe('isMeetingUploadAborted and network error mapping (#13870)', () => {
  it('detects DOMException AbortError and abort-shaped errors only', () => {
    expect(isMeetingUploadAborted(new DOMException('Upload aborted', 'AbortError'))).toBe(true);
    expect(isMeetingUploadAborted({ name: 'AbortError' })).toBe(true);
    expect(isMeetingUploadAborted(new Error('network down'))).toBe(false);
    expect(isMeetingUploadAborted(null)).toBe(false);
    expect(isMeetingUploadAborted(undefined)).toBe(false);
  });

  it('recognizes MEDIA_ALREADY_RECORDED and maps XHR network failure text', () => {
    expect(isMediaAlreadyRecorded({ code: 'MEDIA_ALREADY_RECORDED' })).toBe(true);
    expect(isMediaAlreadyRecorded({ code: 'OTHER_ERROR' })).toBe(false);
    expect(isMediaAlreadyRecorded(null)).toBe(false);
    expect(isNetworkFailure(new TypeError('Failed to fetch'))).toBe(true);
  });
});

describe('validateMeetingMediaFile (#13870)', () => {
  it('exposes the exact existing audio and video accept lists', () => {
    expect(MEETING_AUDIO_ACCEPT).toBe('audio/*,video/*,.mp3,.m4a,.wav,.aac,.ogg,.webm,.opus,.mp4,.mov,.m4v');
    expect(MEETING_VIDEO_ACCEPT).toBe('video/*,.mp4,.mov,.webm,.m4v');
  });

  it('rejects empty or non-positive sizes', () => {
    expect(validateMeetingMediaFile('audio', { name: 'call.mp3', type: 'audio/mpeg', size: 0 })).toBe('empty');
    expect(validateMeetingMediaFile('video', { name: 'call.mp4', type: 'video/mp4', size: -1 })).toBe('empty');
    expect(validateMeetingMediaFile('audio', { name: 'call.mp3', type: 'audio/mpeg', size: Number.NaN })).toBe('empty');
  });

  it('accepts valid audio and video files including codec params and extension fallbacks', () => {
    expect(validateMeetingMediaFile('audio', { name: 'call.mp3', type: 'audio/mpeg', size: 1024 })).toBeNull();
    expect(validateMeetingMediaFile('audio', { name: 'call.m4a', type: 'audio/mp4; codecs="mp4a.40.2"', size: 1024 })).toBeNull();
    expect(validateMeetingMediaFile('audio', { name: 'call.opus', type: '', size: 1024 })).toBeNull();
    expect(validateMeetingMediaFile('audio', { name: 'zoom.mp4', type: 'video/mp4', size: 1024 })).toBeNull();
    expect(validateMeetingMediaFile('video', { name: 'teams.mov', type: 'video/quicktime', size: 1024 })).toBeNull();
    expect(validateMeetingMediaFile('video', { name: 'clip.m4v', type: 'application/octet-stream', size: 1024 })).toBeNull();
  });

  it('rejects unsupported MIME types and spoofed extensions', () => {
    expect(validateMeetingMediaFile('audio', { name: 'notes.txt', type: 'text/plain', size: 100 })).toBe('type');
    expect(validateMeetingMediaFile('audio', { name: 'report.pdf', type: 'application/pdf', size: 100 })).toBe('type');
    expect(validateMeetingMediaFile('audio', { name: 'notes\u202E4pm.txt', type: '', size: 100 })).toBe('type');
    expect(validateMeetingMediaFile('video', { name: 'voice.mp3', type: 'audio/mpeg', size: 100 })).toBe('type');
    expect(validateMeetingMediaFile('video', { name: 'image.png', type: 'image/png', size: 100 })).toBe('type');
  });

  it('enforces 300 MB audio cap and 2 GB video / video-as-audio extraction cap', () => {
    expect(validateMeetingMediaFile('audio', { name: 'a.mp3', type: 'audio/mpeg', size: MAX_MEETING_AUDIO_BYTES })).toBeNull();
    expect(validateMeetingMediaFile('audio', { name: 'a.mp3', type: 'audio/mpeg', size: MAX_MEETING_AUDIO_BYTES + 1 })).toBe('tooLarge');
    expect(validateMeetingMediaFile('audio', { name: 'zoom.mp4', type: 'video/mp4', size: MAX_MEETING_AUDIO_BYTES + 1 })).toBeNull();
    expect(validateMeetingMediaFile('audio', { name: 'zoom.mp4', type: 'video/mp4', size: MAX_MEETING_VIDEO_BYTES + 1 })).toBe('tooLarge');
    expect(validateMeetingMediaFile('video', { name: 'v.mp4', type: 'video/mp4', size: MAX_MEETING_VIDEO_BYTES })).toBeNull();
    expect(validateMeetingMediaFile('video', { name: 'v.mp4', type: 'video/mp4', size: MAX_MEETING_VIDEO_BYTES + 1 })).toBe('tooLarge');
  });
});

describe('formatUploadBytes (#13870)', () => {
  it('formats bytes cleanly across units and guards bad inputs', () => {
    expect(formatUploadBytes(0)).toBe('0 B');
    expect(formatUploadBytes(-5)).toBe('0 B');
    expect(formatUploadBytes(512)).toBe('512 B');
    expect(formatUploadBytes(1536)).toBe('1.5 KB');
    expect(formatUploadBytes(15 * 1024 * 1024)).toBe('15 MB');
    expect(formatUploadBytes(2 * 1024 * 1024 * 1024)).toBe('2 GB');
  });
});

describe('attachStreamAnalyser and prefersReducedMotion (#13870)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns null gracefully when AudioContext is unavailable', () => {
    vi.stubGlobal('AudioContext', undefined);
    vi.stubGlobal('webkitAudioContext', undefined);
    expect(attachStreamAnalyser({} as MediaStream)).toBeNull();
  });

  it('cleans up partial resources and returns null when setup throws', () => {
    const sourceDisconnect = vi.fn();
    const close = vi.fn(async () => undefined);
    class ThrowingAudioContext {
      state = 'running';
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: sourceDisconnect };
      }
      createAnalyser() {
        throw new Error('analyser unsupported');
      }
      close = close;
    }
    vi.stubGlobal('AudioContext', ThrowingAudioContext);
    expect(attachStreamAnalyser({} as MediaStream)).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
    expect(sourceDisconnect).toHaveBeenCalledTimes(1);
  });

  it('handles suspended state without returning false zeros and tears down idempotently', () => {
    const resume = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const sourceDisconnect = vi.fn();
    const analyserDisconnect = vi.fn();
    let sampleValue = 0.25;

    class FakeAudioContext {
      state: 'suspended' | 'running' = 'suspended';
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: sourceDisconnect };
      }
      createAnalyser() {
        return {
          fftSize: 16,
          disconnect: analyserDisconnect,
          getFloatTimeDomainData: (buffer: Float32Array) => {
            buffer.fill(sampleValue);
          },
        };
      }
      resume = resume;
      close = close;
    }

    vi.stubGlobal('AudioContext', FakeAudioContext);
    const handle = attachStreamAnalyser({} as MediaStream);
    expect(handle).not.toBeNull();
    expect(handle!.readRms()).toBeNull();
    expect(resume).toHaveBeenCalled();

    handle!.close();
    handle!.close();
    expect(sourceDisconnect).toHaveBeenCalledTimes(1);
    expect(analyserDisconnect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(handle!.readRms()).toBeNull();

    sampleValue = 0.4;
    expect(handle!.readRms()).toBeNull();
  });

  it('reads RMS from running AudioContext and closes cleanly', () => {
    const close = vi.fn(async () => undefined);
    const sourceDisconnect = vi.fn();
    const analyserDisconnect = vi.fn();

    class RunningAudioContext {
      state = 'running';
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: sourceDisconnect };
      }
      createAnalyser() {
        return {
          fftSize: 8,
          disconnect: analyserDisconnect,
          getFloatTimeDomainData: (buffer: Float32Array) => {
            buffer.fill(0.2);
          },
        };
      }
      close = close;
    }

    vi.stubGlobal('AudioContext', RunningAudioContext);
    const handle = attachStreamAnalyser({} as MediaStream)!;
    expect(handle.readRms()).toBeCloseTo(0.2, 5);
    handle.close();
    expect(sourceDisconnect).toHaveBeenCalledTimes(1);
    expect(analyserDisconnect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('respects window.matchMedia prefers-reduced-motion safely', () => {
    vi.stubGlobal('window', {
      matchMedia: (query: string) => ({ matches: query.includes('prefers-reduced-motion') }),
    });
    expect(prefersReducedMotion()).toBe(true);
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
    });
    expect(prefersReducedMotion()).toBe(false);
  });
});
