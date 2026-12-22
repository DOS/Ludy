// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regressions for meeting-transcript-file (#11493):
// strict TranscriptFileError-only runtime/getter safety, bounded/sanitized defaultSpeaker fallback,
// structural invisible-character and duplicate-BOM hygiene, 1-based line numbers on cueText MARKUP errors,
// combining-mark/ZWJ-safe cuts, and extended single-pass entity decoding.
import { describe, expect, it } from 'vitest';
import {
  TRANSCRIPT_SPEAKER_MAX,
  TRANSCRIPT_TEXT_MAX,
  TranscriptFileError,
  parseTranscriptFile,
  type TranscriptFileFormat,
} from '../src/index.ts';

const CUE = '00:00:01.000 --> 00:00:02.000';
const SRT_CUE = '00:00:01,000 --> 00:00:02,000';
const COMBINING_MARK_RE = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/;
const MARKUP_RE = /<[A-Za-z!/?]/;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function catchTranscriptError(run: () => unknown): TranscriptFileError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(TranscriptFileError);
    return error as TranscriptFileError;
  }
  throw new Error('expected parseTranscriptFile to throw TranscriptFileError');
}

describe('strict TranscriptFileError-only runtime and getter safety (#11493)', () => {
  it('rejects non-string raw inputs cleanly with TranscriptFileError', () => {
    const badRawInputs: readonly unknown[] = [null, undefined, 0, 123, true, false, {}, [], Symbol('raw')];
    for (const bad of badRawInputs) {
      const error = catchTranscriptError(() => parseTranscriptFile('txt', bad as string));
      expect(error.reason).toBe('NOT_TEXT');
      expect(error.line).toBeNull();
    }
  });

  it('rejects invalid format values instead of silently falling through to srt', () => {
    const validSrt = `1\n${SRT_CUE}\nXin chào\n`;
    const badFormats: readonly unknown[] = ['docx', 'pdf', '', 'VTT', 'SRT', 'TXT', null, undefined, 42, {}, []];
    for (const bad of badFormats) {
      const error = catchTranscriptError(() => parseTranscriptFile(bad as TranscriptFileFormat, validSrt));
      expect(error.reason).toBe('NOT_TEXT');
    }
  });

  it('rejects null, array, or non-object options cleanly with TranscriptFileError', () => {
    const validTxt = '[00:00:01] Xin chào\n';
    const badOptions: readonly unknown[] = [null, [], 'Speaker', 42, true, false];
    for (const bad of badOptions) {
      const error = catchTranscriptError(() => parseTranscriptFile('txt', validTxt, bad as { defaultSpeaker?: string }));
      expect(error.reason).toBe('NOT_TEXT');
    }
  });

  it('rejects non-string options.defaultSpeaker values cleanly with TranscriptFileError', () => {
    const validTxt = '[00:00:01] Xin chào\n';
    const badSpeakers: readonly unknown[] = [null, 123, true, {}, [], Symbol('speaker')];
    for (const bad of badSpeakers) {
      const error = catchTranscriptError(() => parseTranscriptFile('txt', validTxt, { defaultSpeaker: bad as string }));
      expect(error.reason).toBe('NOT_TEXT');
    }
  });

  it('catches throwing getters and hostile proxies on options as TranscriptFileError', () => {
    const validTxt = '[00:00:01] Xin chào\n';
    const throwingGetter = Object.defineProperty({}, 'defaultSpeaker', {
      enumerable: true,
      get() {
        throw new Error('hostile getter boom');
      },
    }) as { defaultSpeaker?: string };
    expect(catchTranscriptError(() => parseTranscriptFile('txt', validTxt, throwingGetter)).reason).toBe('NOT_TEXT');

    const throwingProxy = new Proxy(
      {},
      {
        get() {
          throw new TypeError('hostile proxy trap');
        },
      },
    ) as { defaultSpeaker?: string };
    expect(catchTranscriptError(() => parseTranscriptFile('txt', validTxt, throwingProxy)).reason).toBe('NOT_TEXT');

    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    expect(catchTranscriptError(() => parseTranscriptFile('txt', validTxt, revocable.proxy as { defaultSpeaker?: string })).reason).toBe('NOT_TEXT');
  });

  it('accepts omitted options or undefined defaultSpeaker with default fallback', () => {
    expect(parseTranscriptFile('txt', '[00:00:01] Xin chào\n').segments[0]?.speakerLabel).toBe('Người nói');
    expect(parseTranscriptFile('txt', '[00:00:01] Xin chào\n', undefined).segments[0]?.speakerLabel).toBe('Người nói');
    expect(parseTranscriptFile('txt', '[00:00:01] Xin chào\n', {}).segments[0]?.speakerLabel).toBe('Người nói');
    expect(parseTranscriptFile('txt', '[00:00:01] Xin chào\n', { defaultSpeaker: undefined }).segments[0]?.speakerLabel).toBe('Người nói');
  });
});

describe('bounded, sanitized defaultSpeaker fallback (#11493)', () => {
  const sample = '[00:00:01] Xin chào\n';

  it('clamps overlong defaultSpeaker to TRANSCRIPT_SPEAKER_MAX without splitting surrogates or combining marks', () => {
    const plain = parseTranscriptFile('txt', sample, { defaultSpeaker: 'N'.repeat(200) });
    expect(plain.segments[0]?.speakerLabel).toHaveLength(TRANSCRIPT_SPEAKER_MAX);

    const emojiBoundary = parseTranscriptFile('txt', sample, { defaultSpeaker: `${'a'.repeat(TRANSCRIPT_SPEAKER_MAX - 1)}😀bb` });
    const emojiLabel = emojiBoundary.segments[0]?.speakerLabel ?? '';
    expect(emojiLabel).toBe('a'.repeat(TRANSCRIPT_SPEAKER_MAX - 1));
    expect(hasLoneSurrogate(emojiLabel)).toBe(false);

    const combiningBoundary = parseTranscriptFile('txt', sample, { defaultSpeaker: `${'a'.repeat(TRANSCRIPT_SPEAKER_MAX - 1)}x\u0301` });
    expect(combiningBoundary.segments[0]?.speakerLabel).toBe('a'.repeat(TRANSCRIPT_SPEAKER_MAX - 1));

    const multiCombining = parseTranscriptFile('txt', sample, { defaultSpeaker: `${'a'.repeat(TRANSCRIPT_SPEAKER_MAX - 2)}x\u0301\u0323` });
    expect(multiCombining.segments[0]?.speakerLabel).toBe('a'.repeat(TRANSCRIPT_SPEAKER_MAX - 2));
  });

  it('strips lone surrogates, controls, BiDi overrides, and markup from defaultSpeaker and falls back when empty', () => {
    const dirty = parseTranscriptFile('txt', sample, { defaultSpeaker: `Lan\ud800\u202e\u200b\u0007\u034f\udc00 Nguyễn` });
    expect(dirty.segments[0]?.speakerLabel).toBe('Lan Nguyễn');
    expect(hasLoneSurrogate(dirty.segments[0]?.speakerLabel ?? '')).toBe(false);

    const tagged = parseTranscriptFile('txt', sample, { defaultSpeaker: '<b>Lan</b>' });
    expect(tagged.segments[0]?.speakerLabel).toBe('Lan');

    const fallbacks: readonly string[] = [
      '',
      '   \t\n  ',
      '\ud800',
      '\udc00',
      '\ufffd',
      '\u0000\u200b\u202e\u034f',
      '<img src=x onerror=alert(1)>',
      '<<script>img src=x>',
      '&lt;img src=x&gt;',
      '&#60;script&#62;',
      '<<<<<<script>x',
      '<<<<<<a>b>c>d>e>f',
    ];
    for (const speaker of fallbacks) {
      const parsed = parseTranscriptFile('txt', sample, { defaultSpeaker: speaker });
      const label = parsed.segments[0]?.speakerLabel ?? '';
      expect(label).toBe('Người nói');
      expect(label.length).toBeLessThanOrEqual(TRANSCRIPT_SPEAKER_MAX);
      expect(hasLoneSurrogate(label)).toBe(false);
      expect(MARKUP_RE.test(label)).toBe(false);
    }

    const scriptText = parseTranscriptFile('txt', sample, { defaultSpeaker: '<script>alert(1)</script>' });
    const label = scriptText.segments[0]?.speakerLabel ?? '';
    expect(label.length).toBeGreaterThan(0);
    expect(label.length).toBeLessThanOrEqual(TRANSCRIPT_SPEAKER_MAX);
    expect(MARKUP_RE.test(label)).toBe(false);
    expect(label).not.toContain('<');
  });
});

describe('structural invisible-character and duplicate-BOM hygiene (#11493)', () => {
  it('parses VTT with duplicate leading BOMs and invisible/variation chars on header and timing lines', () => {
    const vtt = [
      '\ufeff\ufeff\u200bWEBVTT\u034f - Họp tuần',
      '',
      '1',
      '\ufeff\u200b00:00:01.000\u034f -\u200b-> \u200b00:00:03.500\ufe0f',
      'Lan: Xin chào',
      '',
      '2',
      '\u200b00:00:04.000 --> 00:00:06.000\u034f',
      'Minh: Chào chị',
    ].join('\n');
    const parsed = parseTranscriptFile('vtt', vtt);
    expect(parsed.segments).toEqual([
      { startSeconds: 1, endSeconds: 3.5, speakerLabel: 'Lan', text: 'Xin chào' },
      { startSeconds: 4, endSeconds: 6, speakerLabel: 'Minh', text: 'Chào chị' },
    ]);
  });

  it('parses SRT with duplicate leading BOMs and invisible/variation chars on timing lines', () => {
    const srt = [
      '\ufeff\ufeff1',
      '\u200b00:00:01,000\u034f --> \ufeff00:00:02,500\ufe0f',
      'Xin chào',
      '',
      '2',
      '00:00:03,000 -\u200b-> 00:00:05,000',
      'Tạm biệt',
    ].join('\n');
    const parsed = parseTranscriptFile('srt', srt);
    expect(parsed.segments).toEqual([
      { startSeconds: 1, endSeconds: 2.5, speakerLabel: 'Người nói', text: 'Xin chào' },
      { startSeconds: 3, endSeconds: 5, speakerLabel: 'Người nói', text: 'Tạm biệt' },
    ]);
  });

  it('parses speaker-and-time header TXT with duplicate BOM and invisible/variation chars on header lines', () => {
    const txt = [
      '\ufeff\ufeff\u200bLan Nguyễn\u034f  00:00:05\u200b',
      'Xin chào cả nhóm',
      '',
      '\u200bMinh (\ufeff00:00:12\ufe0f)',
      'Dạ vâng',
      '',
      'Lan Nguyễn [00:00:\u034f20]\u200b',
      'Chốt lịch nhé',
    ].join('\n');
    const parsed = parseTranscriptFile('txt', txt);
    expect(parsed.labelled).toBe(true);
    expect(parsed.estimatedTimes).toBe(false);
    expect(parsed.segments.map((s) => [s.startSeconds, s.speakerLabel, s.text])).toEqual([
      [5, 'Lan Nguyễn', 'Xin chào cả nhóm'],
      [12, 'Minh', 'Dạ vâng'],
      [20, 'Lan Nguyễn', 'Chốt lịch nhé'],
    ]);
  });

  it('parses timestamped TXT lines with duplicate BOM and invisible/variation chars before or inside timestamps', () => {
    const txt = [
      '\ufeff\ufeff\u200b[00:00:05]\u034f Lan: một',
      '\u200b00:00:\u034f10\ufe0f - Minh: hai',
      '\ufeff(00:00:15)\u200b Lan: ba',
    ].join('\n');
    const parsed = parseTranscriptFile('txt', txt);
    expect(parsed.estimatedTimes).toBe(false);
    expect(parsed.segments.map((s) => [s.startSeconds, s.speakerLabel, s.text])).toEqual([
      [5, 'Lan', 'một'],
      [10, 'Minh', 'hai'],
      [15, 'Lan', 'ba'],
    ]);
  });

  it('still rejects a file containing only duplicate BOMs and whitespace as EMPTY', () => {
    expect(catchTranscriptError(() => parseTranscriptFile('txt', '\ufeff\ufeff \r\n\t')).reason).toBe('EMPTY');
  });
});

describe('1-based line numbers on cueText MARKUP errors (#11493)', () => {
  it('attaches the 1-based cue line to raw voice-label MARKUP errors', () => {
    const vtt = `WEBVTT\n\n${CUE}\n<v <b>Lan>xin chào</v>\n`;
    const error = catchTranscriptError(() => parseTranscriptFile('vtt', vtt));
    expect(error.reason).toBe('MARKUP');
    expect(error.line).toBe(3);
  });

  it('attaches the 1-based cue line to stripped cue-body MARKUP errors', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:00:01.000 --> 00:00:02.000',
      'Xin chào',
      '',
      '00:00:03.000 --> 00:00:04.000',
      '<script>alert(1)</script>',
    ].join('\n');
    const error = catchTranscriptError(() => parseTranscriptFile('vtt', vtt));
    expect(error.reason).toBe('MARKUP');
    expect(error.line).toBe(6);
  });

  it('attaches the 1-based cue line to decoded-entity MARKUP errors in cue body and voice label', () => {
    const bodyEntity = `WEBVTT\n\n${CUE}\n&lt;script&gt;alert(1)&lt;/script&gt;\n`;
    const bodyErr = catchTranscriptError(() => parseTranscriptFile('vtt', bodyEntity));
    expect(bodyErr.reason).toBe('MARKUP');
    expect(bodyErr.line).toBe(3);

    const labelEntity = `WEBVTT\n\n${CUE}\n<v &lt;b&gt;Lan>xin chào</v>\n`;
    const labelErr = catchTranscriptError(() => parseTranscriptFile('vtt', labelEntity));
    expect(labelErr.reason).toBe('MARKUP');
    expect(labelErr.line).toBe(3);

    const srtErr = catchTranscriptError(() => parseTranscriptFile('srt', `1\n${SRT_CUE}\n<img src=x onerror=alert(1)>\n`));
    expect(srtErr.reason).toBe('MARKUP');
    expect(srtErr.line).toBe(2);
  });
});

describe('combining-mark/ZWJ-safe cuts and extended single-pass entity decoding (#11493)', () => {
  it('cuts long combining-mark cues without orphaned combining marks or lost text', () => {
    const cases: readonly string[] = [
      `${'a'.repeat(TRANSCRIPT_TEXT_MAX - 1)}x\u0301${'b'.repeat(20)}`,
      `${'a'.repeat(TRANSCRIPT_TEXT_MAX - 2)}x\u0301\u0323${'b'.repeat(20)}`,
      `a${'b\u0300'.repeat(2500)}`,
      `${'a'.repeat(TRANSCRIPT_TEXT_MAX - 2)}😀\u0301${'b'.repeat(20)}`,
    ];
    for (const longText of cases) {
      const parsed = parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n${longText}\n`);
      expect(parsed.segments.length).toBeGreaterThan(1);
      for (const seg of parsed.segments) {
        expect(seg.text.length).toBeGreaterThan(0);
        expect(seg.text.length).toBeLessThanOrEqual(TRANSCRIPT_TEXT_MAX);
        expect(hasLoneSurrogate(seg.text)).toBe(false);
        expect(COMBINING_MARK_RE.test(seg.text[0] ?? '')).toBe(false);
      }
      expect(parsed.segments.map((s) => s.text).join('')).toBe(longText.normalize('NFC'));
    }
  });

  it('guarantees strict forward progress on adversarial all-combining-mark cues', () => {
    const adversarial = `a${'\u0301'.repeat(TRANSCRIPT_TEXT_MAX + 500)}`;
    const parsed = parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n${adversarial}\n`);
    expect(parsed.segments.length).toBe(2);
    for (const seg of parsed.segments) {
      expect(seg.text.length).toBeGreaterThan(0);
      expect(seg.text.length).toBeLessThanOrEqual(TRANSCRIPT_TEXT_MAX);
      expect(hasLoneSurrogate(seg.text)).toBe(false);
    }
    expect(parsed.segments.map((s) => s.text).join('')).toBe(adversarial.normalize('NFC'));
  });

  it('cuts voice labels cleanly without splitting combining marks at TRANSCRIPT_SPEAKER_MAX', () => {
    const vtt1 = `WEBVTT\n\n${CUE}\n<v ${'a'.repeat(TRANSCRIPT_SPEAKER_MAX - 1)}x\u0301>xin chào</v>\n`;
    expect(parseTranscriptFile('vtt', vtt1).segments[0]?.speakerLabel).toBe('a'.repeat(TRANSCRIPT_SPEAKER_MAX - 1));

    const vtt2 = `WEBVTT\n\n${CUE}\n<v ${'a'.repeat(TRANSCRIPT_SPEAKER_MAX - 2)}x\u0301\u0323>xin chào</v>\n`;
    expect(parseTranscriptFile('vtt', vtt2).segments[0]?.speakerLabel).toBe('a'.repeat(TRANSCRIPT_SPEAKER_MAX - 2));
  });

  it('decodes case-insensitive named entities and numeric < / > while keeping decoding strictly single-pass', () => {
    expect(catchTranscriptError(() => parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n&LT;script&GT;alert(1)&LT;/script&GT;`)).reason).toBe('MARKUP');
    expect(catchTranscriptError(() => parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n&Lt;img src=x&Gt;`)).reason).toBe('MARKUP');
    expect(catchTranscriptError(() => parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n&#60;script&#62;alert(1)&#60;/script&#62;`)).reason).toBe('MARKUP');
    expect(catchTranscriptError(() => parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n&#060;img src=x&#062;`)).reason).toBe('MARKUP');
    expect(catchTranscriptError(() => parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n&#x3c;script&#x3e;alert(1)&#x3c;/script&#x3e;`)).reason).toBe('MARKUP');
    expect(catchTranscriptError(() => parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n&#X3C;iframe src=x&#X3E;`)).reason).toBe('MARKUP');
    expect(catchTranscriptError(() => parseTranscriptFile('txt', '[00:00:01] &#60;script&#62;alert(1)&#60;/script&#62;')).reason).toBe('MARKUP');
    expect(catchTranscriptError(() => parseTranscriptFile('srt', `1\n${SRT_CUE}\n&#x003c;svg onload=1&#x003e;`)).reason).toBe('MARKUP');
    expect(catchTranscriptError(() => parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n<v &#60;b&#62;Lan>xin chào</v>`)).reason).toBe('MARKUP');

    // Case-insensitive LRM/RLM and plain numeric comparisons stay clean text.
    const cleanDecoded = parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\nxin&LRM; chào&RLM; &#60; 3 &#62; 2 &amp; &#x3c; 5 &#x3e; 1\n`);
    expect(cleanDecoded.segments[0]?.text).toBe('xin chào < 3 > 2 & < 5 > 1');

    // Single-pass guarantee preserved (pinned by meeting-transcript-file.test.ts:339).
    expect(parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n&amp;lt;img src=x&amp;gt;`).segments[0]?.text).toBe('&lt;img src=x&gt;');
    expect(parseTranscriptFile('vtt', `WEBVTT\n\n${CUE}\n&amp;#60;script&amp;#62;`).segments[0]?.text).toBe('&#60;script&#62;');
  });
});
