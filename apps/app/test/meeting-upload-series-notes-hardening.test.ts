// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for meeting-upload MIME/query validation and series-notes Unicode NFC, dedupe, and finite-limit bounds (#10949).
import { NOTES_BODY_MAX } from '@ludy/kernel-contract';
import { RECORDING_STOP_REASONS, type RecordingStopReason } from '@ludy/meeting-recorder';
import { describe, expect, it } from 'vitest';
import { mediaUploadQuery, needsAudioExtraction } from '../src/lib/meeting-upload.ts';
import { appendNoteLine, noteLineFor } from '../src/lib/series-notes.ts';

describe('needsAudioExtraction hardening (#10949)', () => {
  it('strips MIME parameters and classifies codec-parameterized video and audio types accurately', () => {
    for (const file of [
      { type: 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"', name: 'rec' },
      { type: 'VIDEO/QUICKTIME; profile=high', name: '' },
      { type: '  video/x-m4v ; codecs="avc1"  ', name: 'meeting.bin' },
      { type: 'video/mp4\r\n; codecs="avc1.42E01E"', name: 'rec' },
    ]) {
      expect(needsAudioExtraction(file), `${file.type} ${file.name}`).toBe(true);
    }

    for (const file of [
      { type: 'audio/mp4; codecs="mp4a.40.2"', name: 'meeting.mp4' },
      { type: '  AUDIO/MP4 ; codecs="mp4a.40.2"  ', name: 'zoom.mp4' },
      { type: 'audio/webm; codecs=opus', name: 'call.mov' },
      { type: 'audio/ogg; codecs=opus', name: 'clip.m4v' },
      { type: 'video/ogg; codecs=opus', name: 'voice.ogg' },
      { type: 'video/webm; codecs="vp8, opus"', name: 'voice.webm' },
    ]) {
      expect(needsAudioExtraction(file), `${file.type} ${file.name}`).toBe(false);
    }
  });

  it('scrubs invisible, bidi, control, Unicode-tag, and lone-surrogate characters from type and name', () => {
    for (const file of [
      { type: '', name: 'zoom.mp4\u200B\u202E\u2800 ' },
      { type: '', name: '  teams.mov\uFEFF\u0000\r\n' },
      { type: '', name: 'clip.m4v\u034F\u{E0041}\uD800' },
      { type: '\u200B\u202Evideo/mp4\u0000; codecs="avc1"', name: 'rec' },
      { type: 'application/octet-stream', name: 'Cuo\u0323c ho\u0323p.MP4\u2066\u2069' },
    ]) {
      expect(needsAudioExtraction(file), `${JSON.stringify(file)}`).toBe(true);
    }

    for (const file of [
      { type: '\u200Baudio/mp4\u202E; codecs="mp4a.40.2"', name: 'zoom.mp4' },
      // Bidi RLO spoofing that tries to visually display ".mp4" while the real suffix is ".txt".
      { type: '', name: 'notes\u202E4pm.txt' },
      { type: '', name: 'video.mp4.txt\u200B' },
      { type: '; codecs="avc1"', name: 'notes.txt' },
    ]) {
      expect(needsAudioExtraction(file), `${JSON.stringify(file)}`).toBe(false);
    }
  });

  it('fails closed (false) on null, undefined, primitive, or non-string file/type/name inputs', () => {
    for (const bad of [
      null,
      undefined,
      'video/mp4',
      123,
      true,
      { type: null, name: 'zoom.mp4' },
      { type: undefined, name: 'zoom.mp4' },
      { type: 42, name: 'zoom.mp4' },
      { type: 'video/mp4', name: null },
      { type: 'video/mp4', name: undefined },
      { type: 'video/mp4', name: 123 },
      { type: {}, name: [] },
    ]) {
      expect(needsAudioExtraction(bad as unknown as { type: string; name: string }), JSON.stringify(bad)).toBe(false);
    }
  });

  it('reads file.type and file.name only once to avoid getter TOCTOU', () => {
    let typeReads = 0;
    let nameReads = 0;
    const file = {
      get type() {
        typeReads += 1;
        return typeReads === 1 ? '' : 'audio/mp4';
      },
      get name() {
        nameReads += 1;
        return nameReads === 1 ? 'call.mp4' : 'call.txt';
      },
    };
    expect(needsAudioExtraction(file)).toBe(true);
    expect(typeReads).toBe(1);
    expect(nameReads).toBe(1);
  });
});

describe('mediaUploadQuery hardening (#10949)', () => {
  it('validates runtime input and kind strictly against audio | video', () => {
    expect(() => mediaUploadQuery(null as unknown as { kind: 'audio' })).toThrow(TypeError);
    expect(() => mediaUploadQuery(undefined as unknown as { kind: 'audio' })).toThrow(TypeError);
    expect(() => mediaUploadQuery('audio' as unknown as { kind: 'audio' })).toThrow(TypeError);

    for (const badKind of ['', 'AUDIO', 'VIDEO', 'image', 'audio&extract=audio', 'video?x=1', null, undefined, 1, '__proto__']) {
      expect(
        () => mediaUploadQuery({ kind: badKind as unknown as 'audio' | 'video' }),
        `kind=${JSON.stringify(badKind)}`,
      ).toThrow(RangeError);
    }
  });

  it('emits lengthSeconds only for finite non-negative safe floored integers and normalizes -0 to 0', () => {
    expect(mediaUploadQuery({ kind: 'audio', lengthSeconds: 0 })).toBe('kind=audio&lengthSeconds=0');
    expect(mediaUploadQuery({ kind: 'audio', lengthSeconds: -0 })).toBe('kind=audio&lengthSeconds=0');
    expect(mediaUploadQuery({ kind: 'audio', lengthSeconds: 0.9 })).toBe('kind=audio&lengthSeconds=0');
    expect(mediaUploadQuery({ kind: 'audio', lengthSeconds: 90.7 })).toBe('kind=audio&lengthSeconds=90');
    expect(mediaUploadQuery({ kind: 'video', lengthSeconds: 3600 })).toBe('kind=video&lengthSeconds=3600');

    for (const badLength of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -5,
      -0.01,
      1e25,
      '90',
      null,
      {},
    ]) {
      expect(
        mediaUploadQuery({ kind: 'audio', lengthSeconds: badLength as unknown as number }),
        `lengthSeconds=${String(badLength)}`,
      ).toBe('kind=audio');
    }
  });

  it('validates stopReason via isRecordingStopReason and drops unknown or injected values', () => {
    for (const reason of RECORDING_STOP_REASONS) {
      expect(mediaUploadQuery({ kind: 'audio', stopReason: reason })).toBe(`kind=audio&stopReason=${reason}`);
    }

    for (const badReason of [
      'user',
      'because',
      'mic_lost&extract=audio',
      'mic_lost ',
      ' mic_lost',
      '',
      '__proto__',
      'toString',
      null,
      123,
    ]) {
      expect(
        mediaUploadQuery({ kind: 'audio', stopReason: badReason as unknown as RecordingStopReason }),
        `stopReason=${JSON.stringify(badReason)}`,
      ).toBe('kind=audio');
    }
  });

  it('omits extract=audio whenever kind is video or extractAudio is not strictly true', () => {
    expect(mediaUploadQuery({ kind: 'video', extractAudio: true })).toBe('kind=video');
    expect(mediaUploadQuery({ kind: 'video', lengthSeconds: 45.9, stopReason: 'mic_lost', extractAudio: true })).toBe(
      'kind=video&lengthSeconds=45&stopReason=mic_lost',
    );
    expect(mediaUploadQuery({ kind: 'audio', extractAudio: 'true' as unknown as boolean })).toBe('kind=audio');
    expect(mediaUploadQuery({ kind: 'audio', extractAudio: 1 as unknown as boolean })).toBe('kind=audio');
    expect(mediaUploadQuery({ kind: 'audio', extractAudio: true })).toBe('kind=audio&extract=audio');
  });
});

describe('noteLineFor hardening (#10949)', () => {
  it('normalizes Vietnamese NFD to NFC and strips control, invisible, bidi, tag, and lone-surrogate chars', () => {
    const nfdTitle = 'Ho\u0323p tua\u0302\u0300n\u200B\u202E\u0000\u{E0041}\uD800';
    const nfdWho = 'Nguye\u0302\u0303n\uFEFF\u034F\uDC00 An';
    const result = noteLineFor(nfdTitle, nfdWho);
    expect(result).toBe('- Họp tuần (Nguyễn An)');
    expect(result).toBe(result.normalize('NFC'));
  });

  it('preserves valid surrogate-pair emojis while collapsing all Unicode line breaks', () => {
    expect(noteLineFor('Chốt\r\ngiá\u2028mới\u2029😀', 'An\t\u0085Bình')).toBe('- Chốt giá mới 😀 (An Bình)');
  });

  it('drops invisible-only or non-string who so empty parentheses are never emitted', () => {
    for (const badWho of ['', '   ', '\u200B', '\u202E\u2066\u2069', '\uFEFF\u034F\u180E\u2800\u3164', '\uD800', '\uDC00', '\uDC00\uD800', '\u{E0001}', '\u0000\u001B', null, undefined, 123]) {
      expect(noteLineFor('Gọi lại khách', badWho as unknown as string), JSON.stringify(badWho)).toBe('- Gọi lại khách');
    }
  });

  it('returns empty string for empty, whitespace-only, invisible-only, or non-string title without emitting corrupt bullets', () => {
    for (const badTitle of ['', '   ', '\r\n\t\u2028\u2029', '\u200B\u202E\uFEFF', '\uD800', '\u{E0000}\u{E007F}', '\u0000', null, undefined, 42]) {
      expect(noteLineFor(badTitle as unknown as string, ''), JSON.stringify(badTitle)).toBe('');
      expect(noteLineFor(badTitle as unknown as string, 'Nam'), JSON.stringify(badTitle)).toBe('');
    }
  });
});

describe('appendNoteLine hardening (#10949)', () => {
  it('deduplicates across CRLF, LF, CR, LS, PS line endings, trailing whitespace, invisible chars, and Vietnamese NFD/NFC', () => {
    const nfdLine = '- Ho\u0323p (An)';
    const nfcLine = '- Họp (An)';

    const bodies = [
      `Ghi chú\r\n${nfdLine}   \r\nKhác`,
      `Ghi chú\n  ${nfdLine}\u200B  \nKhác`,
      `Ghi chú\r${nfdLine}\rKhác`,
      `Ghi chú\u2028${nfdLine}\u2028Khác`,
      `Ghi chú\u2029${nfdLine}\u2029Khác`,
      `Ghi chú\r\n${nfcLine}\r\nKhác`,
    ];

    for (const body of bodies) {
      expect(appendNoteLine(body, nfcLine), JSON.stringify(body)).toBe(body);
      expect(appendNoteLine(body, nfdLine), JSON.stringify(body)).toBe(body);
    }
  });

  it('rejects blank, invisible-only, or non-string lines without modifying existing body', () => {
    const body = 'Ghi chú hiện có';
    for (const badLine of ['', '   ', '\r\n\t\u2028\u2029', '\u200B\u202E\uFEFF\u034F', '\uD800', '\u{E0041}', null, undefined, 123]) {
      expect(appendNoteLine(body, badLine as unknown as string), JSON.stringify(badLine)).toBe(body);
      expect(appendNoteLine('', badLine as unknown as string), JSON.stringify(badLine)).toBe('');
    }
  });

  it('collapses embedded line breaks, strips bidi/invisible/surrogates, and normalizes NFC in appended line', () => {
    expect(appendNoteLine('Ghi chú cũ', '- Ho\u0323p\r\n- Chốt giá\u2028xong\u2029\u200B\u202E\uD800')).toBe(
      'Ghi chú cũ\n- Họp - Chốt giá xong',
    );
    expect(appendNoteLine('Ghi chú cũ\n- Họp - Chốt giá xong', '- Ho\u0323p\n- Chốt giá xong')).toBe(
      'Ghi chú cũ\n- Họp - Chốt giá xong',
    );
  });

  it('treats invisible-only or non-string body as empty when appending a clean line', () => {
    expect(appendNoteLine('\u200B\u202E\r\n', '- Việc mới')).toBe('- Việc mới');
    expect(appendNoteLine(null as unknown as string, '- Việc mới')).toBe('- Việc mới');
    expect(appendNoteLine(undefined as unknown as string, '- Việc mới')).toBe('- Việc mới');
  });

  it('defaults non-finite max (including NaN and Infinity) to NOTES_BODY_MAX so NaN never bypasses the cap', () => {
    const atCap = 'x'.repeat(NOTES_BODY_MAX);
    expect(appendNoteLine(atCap, '- Việc mới', Number.NaN)).toBeNull();
    expect(appendNoteLine(atCap, '- Việc mới', Number.POSITIVE_INFINITY)).toBeNull();
    expect(appendNoteLine(atCap, '- Việc mới', Number.NEGATIVE_INFINITY)).toBeNull();
    expect(appendNoteLine(atCap, '- Việc mới', '10000' as unknown as number)).toBeNull();

    const underCap = 'x'.repeat(NOTES_BODY_MAX - 4);
    expect(appendNoteLine(underCap, '- a', Number.NaN)).toBe(`${underCap}\n- a`);
    expect(appendNoteLine(underCap, '- a', Number.POSITIVE_INFINITY)).toBe(`${underCap}\n- a`);
    expect(appendNoteLine(underCap, '- a', Number.NEGATIVE_INFINITY)).toBe(`${underCap}\n- a`);
    expect(appendNoteLine(underCap, '- ab', Number.NaN)).toBeNull();
  });

  it('floors finite max values and returns null whenever floored max <= 0 or code-point count exceeds max', () => {
    for (const nonPositive of [0, -0, -1, -100, 0.5, 0.99]) {
      expect(appendNoteLine('', '- a', nonPositive), `max=${String(nonPositive)}`).toBeNull();
      expect(appendNoteLine('Ghi chú', '- a', nonPositive), `max=${String(nonPositive)}`).toBeNull();
    }

    // '😀\n- a' is 5 code points (6 UTF-16 units); 5.9 floors to 5.
    expect(appendNoteLine('😀', '- a', 5.9)).toBe('😀\n- a');
    expect(appendNoteLine('😀', '- ab', 5.9)).toBeNull();

    // Exact code-point boundary with astral emojis: '😀🚀\n- a' = 6 code points.
    expect(appendNoteLine('😀🚀', '- a', 6)).toBe('😀🚀\n- a');
    expect(appendNoteLine('😀🚀', '- a', 5)).toBeNull();
  });
});
