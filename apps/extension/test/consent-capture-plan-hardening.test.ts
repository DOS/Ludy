// SPDX-License-Identifier: AGPL-3.0-only
// The consent gate and the capture planner fail closed on invisible titles, hostile inputs and mutated allowlists (#10982).
import { describe, expect, it } from 'vitest';
import { capturePlan, recorderMimeCandidates } from '../src/capture-plan.ts';
import {
  BUILT_IN_SUMMARY_TEMPLATES,
  CONSENT_METHODS,
  consentBlocker,
  isBuiltInSummaryTemplate,
  isConsentMethod,
  isMeetingLanguage,
  isMeetingVisibility,
  isWrittenConsentMethod,
  MEETING_LANGUAGES,
  MEETING_VISIBILITIES,
  resolveStartConsent,
  startFormBlocker,
  WRITTEN_CONSENT_METHODS,
  type ConsentInput,
} from '../src/consent.ts';

const ok = { title: 'Họp tuần', consentMethod: 'in_call_chat', consentAgreed: true };
const supports = () => true;

function throwingGetter(key: string, base: Record<string, unknown>): ConsentInput {
  const target = { ...base };
  Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  return target as unknown as ConsentInput;
}

function revokedProxy<T>(): T {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy as T;
}

describe('consent gate hardening (#10982)', () => {
  it('treats titles made only of invisible fillers, tags or lone surrogates as missing', () => {
    const blanks = [
      '\u115F',
      '\u1160',
      '\u3164',
      '\uFFA0',
      '\u2800',
      '\u180B\u180C\u180D\u180E\u180F',
      '\u034F',
      '\uFE0F',
      '\u{E0001}\u{E007F}',
      '\u{E0100}',
      '\u2028\u2029',
      '\uFFF9\uFFFA\uFFFB',
      '\uD800',
      '\uDFFF',
      '\uD800\u200B\uDC00',
      ' \u3164 \u2800 \u200B ',
    ];
    for (const title of blanks) {
      expect(consentBlocker({ ...ok, title })).toBe('title');
      expect(startFormBlocker({ ...ok, title }, false)).toBe('title');
      expect(startFormBlocker({ ...ok, title }, true)).toBe('title');
    }
    expect(consentBlocker({ ...ok, title: 'Họp\u3164 tuần' })).toBeNull();
  });

  it('keeps a valid surrogate pair (emoji) as a visible title', () => {
    expect(consentBlocker({ ...ok, title: '\u{1F4C5}' })).toBeNull();
    expect(resolveStartConsent({ ...ok, title: 'Họp \u{1F4C5}' }, true).title).toBe('Họp \u{1F4C5}');
  });

  it('fails closed on throwing own getters and revoked proxies', () => {
    for (const key of ['title', 'consentMethod', 'consentAgreed']) {
      const input = throwingGetter(key, ok);
      expect(() => consentBlocker(input)).not.toThrow();
      expect(consentBlocker(input)).not.toBeNull();
      expect(() => resolveStartConsent(input, true)).not.toThrow();
      expect(startFormBlocker(input, true)).not.toBeNull();
    }
    const revoked = revokedProxy<ConsentInput>();
    expect(consentBlocker(revoked)).toBe('title');
    expect(resolveStartConsent(revoked, false)).toEqual({ title: '', consentMethod: '', consentAgreed: false });
    expect(startFormBlocker(revoked, true)).toBe('title');
  });

  it('freezes every allowlist and keeps the gate unchanged when mutation is attempted', () => {
    for (const list of [CONSENT_METHODS, WRITTEN_CONSENT_METHODS, BUILT_IN_SUMMARY_TEMPLATES, MEETING_LANGUAGES, MEETING_VISIBILITIES]) {
      expect(Object.isFrozen(list)).toBe(true);
      expect(() => (list as unknown as string[]).push('told_at_start')).toThrow(TypeError);
    }
    expect(isConsentMethod('told_at_start')).toBe(true);
    expect(isConsentMethod('in_call_chat')).toBe(true);
    expect(isConsentMethod('platform_notice')).toBe(false);
    expect(isConsentMethod('by_magic')).toBe(false);
    expect(isWrittenConsentMethod('told_at_start')).toBe(false);
    expect(startFormBlocker({ ...ok, consentMethod: 'told_at_start' }, true)).toBe('consentMethod');
    expect(consentBlocker({ ...ok, consentMethod: 'by_magic' })).toBe('consentMethod');
    expect(isBuiltInSummaryTemplate('general')).toBe(true);
    expect(isBuiltInSummaryTemplate('push')).toBe(false);
    expect(isMeetingLanguage('vi')).toBe(true);
    expect(isMeetingLanguage('fr')).toBe(false);
    expect(isMeetingVisibility('org')).toBe(true);
    expect(isMeetingVisibility('public')).toBe(false);
  });

  it('returns a clean NFC title from resolveStartConsent and leaves a plain NFC title unchanged', () => {
    const nfd = 'Ho\u0323p tua\u0302\u0300n';
    const cleaned = resolveStartConsent({ ...ok, title: `\u202E ${nfd}\u200B\u2028  \u3164` }, true).title;
    expect(cleaned).toBe('Họp tuần');
    expect(cleaned).toBe(cleaned.normalize('NFC'));
    expect(resolveStartConsent({ ...ok, title: 'Họp  giao\tban' }, false).title).toBe('Họp giao ban');
    expect(resolveStartConsent({ ...ok, title: 'Họp tuần' }, false).title).toBe('Họp tuần');
    expect(resolveStartConsent({ ...ok, title: '\u3164\u2800' }, false).title).toBe('');
    expect(resolveStartConsent({ ...ok, title: '\uD800\u200B\uDC00' }, true).title).toBe('');
  });
});

describe('capture plan hardening (#10982)', () => {
  it('rejects streamIds with C1, separator, format, interlinear, Mongolian FVS, surrogate chars, or over 2048 chars', () => {
    const bad = [
      'stream\u0085id',
      'stream\u009Fid',
      'stream\u2028id',
      'stream\u2029id',
      'stream\u202Eid',
      'stream\u200Bid',
      'stream\uFEFFid',
      'stream\uFFF9id',
      'stream\uFFFAid',
      'stream\uFFFBid',
      'stream\u180Bid',
      'stream\u180Cid',
      'stream\u180Did',
      'stream\u180Fid',
      'stream\u0600id',
      'stream\uD800id',
      'x'.repeat(2049),
    ];
    for (const streamId of bad) {
      expect(() => capturePlan({ streamId, keepVideo: false, isTypeSupported: supports })).toThrow(RangeError);
    }
    const max = 'x'.repeat(2048);
    expect(capturePlan({ streamId: max, keepVideo: false, isTypeSupported: supports }).tabConstraints.audio.mandatory.chromeMediaSourceId).toBe(max);
  });

  it('throws RangeError on a revoked proxy and fails closed to audio on throwing getters', () => {
    expect(() => capturePlan(revokedProxy<Parameters<typeof capturePlan>[0]>())).toThrow(RangeError);

    const throwingStream = { keepVideo: true, isTypeSupported: supports } as Record<string, unknown>;
    Object.defineProperty(throwingStream, 'streamId', {
      get() {
        throw new Error('boom');
      },
    });
    expect(() => capturePlan(throwingStream as unknown as Parameters<typeof capturePlan>[0])).toThrow(RangeError);

    for (const key of ['keepVideo', 'isTypeSupported']) {
      const input = { streamId: 's-1', keepVideo: true, isTypeSupported: supports } as Record<string, unknown>;
      Object.defineProperty(input, key, {
        get() {
          throw new Error('boom');
        },
      });
      const plan = capturePlan(input as unknown as Parameters<typeof capturePlan>[0]);
      if (key === 'keepVideo') {
        expect(plan.kind).toBe('audio');
        expect(plan.tabConstraints.video).toBe(false);
      } else {
        expect(plan.mimeCandidates).toEqual([undefined]);
      }
    }
  });

  it('never offers an unsafe or over-long MIME type', () => {
    const accepted = recorderMimeCandidates(supports, 'audio');
    for (const mime of accepted.slice(0, -1)) {
      expect(typeof mime).toBe('string');
      expect((mime as string).length).toBeLessThanOrEqual(256);
    }
    expect(accepted.at(-1)).toBeUndefined();
  });
});

describe('consent title whitespace (#10982)', () => {
  it('turns a newline or tab between words into a single space', () => {
    expect(resolveStartConsent({ ...ok, title: 'Họp\nKH' }, true).title).toBe('Họp KH');
    expect(resolveStartConsent({ ...ok, title: 'Họp\r\n\tKH' }, false).title).toBe('Họp KH');
  });
});
