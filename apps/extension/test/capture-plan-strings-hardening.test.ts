// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capturePlan } from '../src/capture-plan.ts';
import { ENGLISH, VIETNAMESE, browserLanguage, chooseStrings } from '../src/strings.ts';

const supports = () => true;

const UNSAFE_UNICODE_SAMPLES: Array<[string, string]> = [
  ['C1 NEL', '\u0085'],
  ['C1 start', '\u0080'],
  ['C1 end', '\u009f'],
  ['line separator', '\u2028'],
  ['paragraph separator', '\u2029'],
  ['soft hyphen', '\u00ad'],
  ['combining grapheme joiner', '\u034f'],
  ['Arabic letter mark', '\u061c'],
  ['Hangul choseong filler', '\u115f'],
  ['Hangul jungseong filler', '\u1160'],
  ['Mongolian vowel separator', '\u180e'],
  ['ZWSP', '\u200b'],
  ['ZWNJ', '\u200c'],
  ['ZWJ', '\u200d'],
  ['LRM', '\u200e'],
  ['RLM', '\u200f'],
  ['LRE', '\u202a'],
  ['RLO', '\u202e'],
  ['word joiner', '\u2060'],
  ['LRI', '\u2066'],
  ['PDI', '\u2069'],
  ['Braille blank', '\u2800'],
  ['Hangul filler', '\u3164'],
  ['BMP variation selector start', '\ufe00'],
  ['BMP variation selector end', '\ufe0f'],
  ['BOM', '\ufeff'],
  ['halfwidth Hangul filler', '\uffa0'],
  ['Unicode tag start', '\u{e0000}'],
  ['Unicode tag letter', '\u{e0041}'],
  ['Unicode tag end', '\u{e007f}'],
  ['variation selector supplement start', '\u{e0100}'],
  ['variation selector supplement end', '\u{e01ef}'],
  ['lone high surrogate', '\ud800'],
  ['lone low surrogate', '\udc00'],
  ['reversed surrogates', '\udc00\ud800'],
];

describe('capture-plan streamId, MIME, and Proxy hardening (#11651)', () => {
  afterEach(() => {
    vi.doUnmock('@ludy/meeting-recorder');
    vi.resetModules();
  });

  it('rejects C1 controls, BiDi, invisible fillers, variation selectors, tags, lone surrogates, and overlong streamIds', () => {
    for (const [, sample] of UNSAFE_UNICODE_SAMPLES) {
      expect(() =>
        capturePlan({ streamId: sample, keepVideo: false, isTypeSupported: supports }),
      ).toThrow(RangeError);
      expect(() =>
        capturePlan({ streamId: `tab-${sample}-id`, keepVideo: false, isTypeSupported: supports }),
      ).toThrow(RangeError);
    }

    // Trailing lone high surrogate at end of string
    expect(() =>
      capturePlan({ streamId: 'tab-stream\ud83d', keepVideo: false, isTypeSupported: supports }),
    ).toThrow(RangeError);

    // Exact boundary length (2048) is accepted; 2049 is rejected
    const exactMax = 'a'.repeat(2048);
    const maxPlan = capturePlan({ streamId: exactMax, keepVideo: false, isTypeSupported: supports });
    expect(maxPlan.tabConstraints.audio.mandatory.chromeMediaSourceId).toBe(exactMax);

    expect(() =>
      capturePlan({ streamId: 'a'.repeat(2049), keepVideo: false, isTypeSupported: supports }),
    ).toThrow(RangeError);

    // Valid ASCII-spaced streamId and valid non-tag astral code points remain accepted verbatim
    const verbatim = '  tab-stream_01:abc/xyz  ';
    const verbatimPlan = capturePlan({ streamId: verbatim, keepVideo: true, isTypeSupported: supports });
    expect(verbatimPlan.tabConstraints.audio.mandatory.chromeMediaSourceId).toBe(verbatim);
    expect(verbatimPlan.tabConstraints.video).toEqual({
      mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: verbatim },
    });

    const validAstral = 'tab-\u{1f600}-id';
    const astralPlan = capturePlan({ streamId: validAstral, keepVideo: false, isTypeSupported: supports });
    expect(astralPlan.tabConstraints.audio.mandatory.chromeMediaSourceId).toBe(validAstral);
  });

  it('enforces bounded printable-ASCII MIME token and parameter validation while preserving custom same-family tokens', async () => {
    const loadWithPreferred = async (mockPreferred: unknown) => {
      vi.resetModules();
      vi.doMock('@ludy/meeting-recorder', () => ({
        pickRecorderMime: () => mockPreferred,
      }));
      return import('../src/capture-plan.ts');
    };

    // Valid custom same-family and parameterized MIME types
    const validPreferredValues = [
      'audio/x-custom',
      'audio/webm; codecs=opus',
      'audio/webm;codecs="opus"',
      'audio/mp4; codecs="mp4a.40.2"',
      'audio/webm; codecs=opus; profile=0',
      `audio/webm;codecs=${'a'.repeat(256 - 'audio/webm;codecs='.length)}`,
    ];
    for (const validPreferred of validPreferredValues) {
      const mod = await loadWithPreferred(validPreferred);
      const result = mod.recorderMimeCandidates((t) => t === 'audio/mp4', 'audio');
      expect(result).toEqual([validPreferred, 'audio/mp4', undefined]);
    }

    // Invalid: overlong, controls, C1, non-ASCII, invisible/BiDi, lone surrogates, HTML/angle-bracket, malformed params
    const invalidPreferredValues = [
      `audio/webm;codecs=${'a'.repeat(257 - 'audio/webm;codecs='.length)}`,
      'audio/<script>alert(1)</script>',
      'audio/webm;codecs=<img src=x>',
      'audio/webm;codecs=opus;badparam',
      'audio/webm;codecs=',
      'audio/webm;=opus',
      'audio/webm;',
      'audio/webm;;codecs=opus',
      'audio/webm ',
      'audio/webm;codecs=opus ',
      'audio/ webm',
      'audio/webm;\tcodecs=opus',
      'audio/webm\u0085',
      'audio/webm\u200b',
      'audio/webm\u202e',
      'audio/webm\u{e0041}',
      'audio/webm\ud800',
      'audio/wébm',
      'audio/webm;codecs="opus"evil',
      'audio/webm;codecs=""',
      'audio/webm;codecs=opus, ',
      'audio/webm/extra',
    ];

    for (const invalidPreferred of invalidPreferredValues) {
      const mod = await loadWithPreferred(invalidPreferred);
      const result = mod.recorderMimeCandidates((t) => t === 'audio/mp4', 'audio');
      expect(result).toEqual(['audio/mp4', undefined]);
    }
  });

  it('fails closed on revoked Proxies and throwing getters in capturePlan', () => {
    const { proxy: revokedInput, revoke: revokeInput } = Proxy.revocable(
      { streamId: 'tab-1', keepVideo: true, isTypeSupported: supports },
      {},
    );
    revokeInput();
    expect(() => capturePlan(revokedInput)).toThrow(RangeError);

    const throwingHasOwnProxy = new Proxy(
      { streamId: 'tab-1', keepVideo: true, isTypeSupported: supports },
      {
        getOwnPropertyDescriptor() {
          throw new Error('descriptor blocked');
        },
      },
    );
    expect(() => capturePlan(throwingHasOwnProxy)).toThrow(RangeError);

    const throwingStreamId = {
      get streamId(): string {
        throw new Error('streamId getter blocked');
      },
      keepVideo: true,
      isTypeSupported: supports,
    };
    expect(() => capturePlan(throwingStreamId)).toThrow(RangeError);

    // Throwing keepVideo getter fails closed to audio-only
    const throwingKeepVideo = {
      streamId: 'stream-safe',
      get keepVideo(): boolean {
        throw new Error('keepVideo getter blocked');
      },
      isTypeSupported: supports,
    };
    const audioFallback = capturePlan(throwingKeepVideo);
    expect(audioFallback.kind).toBe('audio');
    expect(audioFallback.tabConstraints.video).toBe(false);
    expect(audioFallback.tabConstraints.audio.mandatory.chromeMediaSourceId).toBe('stream-safe');
    expect(audioFallback.mimeType).toMatch(/^audio\//);

    // Throwing isTypeSupported getter fails closed to [undefined]
    const throwingProbeGetter = {
      streamId: 'stream-safe-2',
      keepVideo: true,
      get isTypeSupported(): (type: string) => boolean {
        throw new Error('isTypeSupported getter blocked');
      },
    };
    const probeFallback = capturePlan(throwingProbeGetter);
    expect(probeFallback.kind).toBe('video');
    expect(probeFallback.mimeType).toBeUndefined();
    expect(probeFallback.mimeCandidates).toEqual([undefined]);

    // Revoked function Proxy for isTypeSupported fails closed to [undefined]
    const { proxy: revokedProbe, revoke: revokeProbe } = Proxy.revocable(supports, {});
    revokeProbe();
    const revokedProbePlan = capturePlan({
      streamId: 'stream-safe-3',
      keepVideo: false,
      isTypeSupported: revokedProbe,
    });
    expect(revokedProbePlan.kind).toBe('audio');
    expect(revokedProbePlan.mimeType).toBeUndefined();
    expect(revokedProbePlan.mimeCandidates).toEqual([undefined]);
  });
});

describe('strings invisible-tag and length fallback hardening (#11651)', () => {
  it('rejects extended invisible, variation selector, tag, separator, and surrogate characters in chooseStrings', () => {
    for (const [, sample] of UNSAFE_UNICODE_SAMPLES) {
      expect(chooseStrings(sample)).toBe(VIETNAMESE);
      expect(chooseStrings(`en-US${sample}`)).toBe(VIETNAMESE);
      expect(chooseStrings(`${sample}en-US`)).toBe(VIETNAMESE);
    }
    expect(chooseStrings('en-US\ud83d')).toBe(VIETNAMESE);
    expect(chooseStrings('en-US')).toBe(ENGLISH);
  });

  it('skips invisible-only, control/BiDi-bearing, and overlong tags in chrome.i18n and navigator.language', () => {
    const badTags = [
      ...UNSAFE_UNICODE_SAMPLES.map(([, sample]) => sample),
      ...UNSAFE_UNICODE_SAMPLES.map(([, sample]) => `en-US${sample}`),
      'en\u0000',
      'en\n',
      'en-US\u007f',
      `en${'-us'.repeat(43)}`, // length 131 > 128
      'a'.repeat(129),
    ];

    for (const badTag of badTags) {
      // Bad chrome.i18n.getUILanguage falls back to navigator.language
      expect(
        browserLanguage({
          chrome: { i18n: { getUILanguage: () => badTag } },
          navigator: { language: 'en-GB', languages: ['vi-VN'] },
        }),
      ).toBe('en-GB');

      // Bad chrome.i18n and bad navigator.language fall back to later valid navigator.languages entry
      expect(
        browserLanguage({
          chrome: { i18n: { getUILanguage: () => badTag } },
          navigator: { language: badTag, languages: [badTag, 'en-AU', 'vi-VN'] },
        }),
      ).toBe('en-AU');
    }

    // All sources invalid -> undefined -> VIETNAMESE default in chooseStrings
    const resolved = browserLanguage({
      chrome: { i18n: { getUILanguage: () => '\u200b\u3164' } },
      navigator: {
        language: 'en-US\u202e',
        languages: ['\ufeff', '\u{e0041}', '\ud800', 'a'.repeat(129)],
      },
    });
    expect(resolved).toBeUndefined();
    expect(chooseStrings(resolved)).toBe(VIETNAMESE);

    // Exact 128-char tag is accepted by browserLanguage
    const exact128 = `en${'-us'.repeat(42)}`; // length 2 + 126 = 128
    expect(exact128.length).toBe(128);
    expect(
      browserLanguage({
        chrome: { i18n: { getUILanguage: () => exact128 } },
        navigator: { language: 'vi-VN' },
      }),
    ).toBe(exact128);
    expect(chooseStrings(exact128)).toBe(ENGLISH);
  });
});
