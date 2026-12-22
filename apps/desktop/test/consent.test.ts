// SPDX-License-Identifier: AGPL-3.0-only
// Verifies desktop recording notice stays byte-for-byte identical to packages/meeting-recorder/src/notice.ts, plus consent & 409 copy rules.
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  CONSENT_METHODS,
  RECORDING_NOTICE,
  consentBlocker,
  formatCaptureAlreadyRunning,
  noticeToCopy,
} from '../src/capture/consent.ts';
import {
  UI_BUNDLE_MIME,
  UI_CSP,
  isExpectedUiOrigin,
  isWindowMainFrameSender,
  resolveUiBundleFile,
  type IpcFrameLike,
  type IpcTargetWindowLike,
} from '../src/capture/ui-bundle.ts';
import { parseCaptureHeld } from '../src/server-api.ts';
import { CAPTURE_UI_SPECS } from '../src/capture/desktop-capture.ts';
import {
  bootConsentUi,
  cleanOfferedWindowTitle,
  consentStartBlocker,
  formatConsentAgendaCountdown,
  formatConsentOptionsSummary,
  type ConsentViewState,
} from '../src/capture/ui/consent-ui.ts';

async function loadCanonicalNotice(): Promise<typeof RECORDING_NOTICE> {
  const path = fileURLToPath(new URL('../../../packages/meeting-recorder/src/notice.ts', import.meta.url));
  const raw = readFileSync(path, 'utf8');
  const js = stripTypeScriptTypes(raw, { mode: 'strip' });
  const mod = (await import(`data:text/javascript;base64,${Buffer.from(js, 'utf8').toString('base64')}`)) as {
    RECORDING_NOTICE: typeof RECORDING_NOTICE;
  };
  return mod.RECORDING_NOTICE;
}

describe('RECORDING_NOTICE sync', () => {
  it('matches packages/meeting-recorder/src/notice.ts verbatim', async () => {
    const canonical = await loadCanonicalNotice();
    expect(RECORDING_NOTICE).toEqual(canonical);
    expect(RECORDING_NOTICE.version).toBe('2026-11-v1');
    expect(RECORDING_NOTICE.reviewed).toBe(false);
    expect(RECORDING_NOTICE.reviewIssue).toBe(2585);
  });

  it('returns matching notice text and version for vi and en copy', () => {
    expect(noticeToCopy('vi')).toEqual({ text: RECORDING_NOTICE.text.vi, version: RECORDING_NOTICE.version });
    expect(noticeToCopy('en')).toEqual({ text: RECORDING_NOTICE.text.en, version: RECORDING_NOTICE.version });
  });

  it('freezes RECORDING_NOTICE and falls back to vi on invalid or prototype noticeToCopy languages (#10353)', () => {
    expect(Object.isFrozen(RECORDING_NOTICE)).toBe(true);
    expect(Object.isFrozen(RECORDING_NOTICE.text)).toBe(true);
    expect(() => {
      (RECORDING_NOTICE as { version: string }).version = 'mutated';
    }).toThrow(TypeError);
    expect(() => {
      (RECORDING_NOTICE.text as { vi: string }).vi = 'mutated';
    }).toThrow(TypeError);

    const expectedVi = { text: RECORDING_NOTICE.text.vi, version: RECORDING_NOTICE.version };
    for (const badLang of ['fr', '', undefined, null, 'toString', 'constructor', '__proto__', 'valueOf', 123, {}]) {
      const result = noticeToCopy(badLang as unknown as Parameters<typeof noticeToCopy>[0]);
      expect(result).toEqual(expectedVi);
      expect(typeof result.text).toBe('string');
    }
  });
});

describe('consentBlocker', () => {
  it('blocks missing title, unknown consent method, and unticked checkbox before allowing capture', () => {
    expect(consentBlocker({ title: '   ', consentMethod: 'told_at_start', consentAgreed: true })).toBe('title');
    expect(consentBlocker({ title: 'Standup', consentMethod: 'guessed', consentAgreed: true })).toBe('consentMethod');
    expect(consentBlocker({ title: 'Standup', consentMethod: 'told_at_start', consentAgreed: false })).toBe('consentAgreed');
    for (const method of CONSENT_METHODS) {
      expect(consentBlocker({ title: 'Weekly Sync', consentMethod: method, consentAgreed: true })).toBeNull();
    }
    expect(consentBlocker({ title: 'Standup', consentMethod: 'told_at_start', consentAgreed: true, strictConsentPolicy: true })).toBe(
      'consentMethod',
    );
    expect(consentBlocker({ title: 'Standup', consentMethod: 'in_call_chat', consentAgreed: true, strictConsentPolicy: true })).toBeNull();
  });

  it('fails closed on invisible/bidi/control-only titles, non-boolean flags, and malformed runtime inputs (#10353)', () => {
    type ConsentBlockerInput = Parameters<typeof consentBlocker>[0];

    // Invisible, zero-width, bidi, soft-hyphen, and C0/C1 control-only titles are rejected.
    for (const invisibleTitle of [
      '\u200B',
      '\uFEFF',
      '\u202E',
      '\u00AD',
      '\u0000\u001F\u007F\u009F',
      ' \u200B\uFEFF\u202E\u00AD\t\n ',
    ]) {
      expect(consentBlocker({ title: invisibleTitle, consentMethod: 'in_call_chat', consentAgreed: true })).toBe('title');
    }

    // Real visible titles remain accepted.
    expect(consentBlocker({ title: 'Họp tuần 🚀', consentMethod: 'in_call_chat', consentAgreed: true })).toBeNull();
    expect(consentBlocker({ title: '\u200BStandup', consentMethod: 'in_call_chat', consentAgreed: true })).toBeNull();

    // Non-boolean truthy consentAgreed values fail closed.
    for (const badAgreed of ['false', 'true', 1, {}, [], null, undefined]) {
      expect(
        consentBlocker({
          title: 'Standup',
          consentMethod: 'in_call_chat',
          consentAgreed: badAgreed as unknown as boolean,
        }),
      ).toBe('consentAgreed');
    }

    // Explicit false or omitted strictConsentPolicy allows told_at_start; malformed policy flags fail closed as strict.
    expect(consentBlocker({ title: 'Standup', consentMethod: 'told_at_start', consentAgreed: true, strictConsentPolicy: false })).toBeNull();
    for (const badPolicy of ['false', 0, null, '', {}]) {
      expect(
        consentBlocker({
          title: 'Standup',
          consentMethod: 'told_at_start',
          consentAgreed: true,
          strictConsentPolicy: badPolicy as unknown as boolean,
        }),
      ).toBe('consentMethod');
      expect(
        consentBlocker({
          title: 'Standup',
          consentMethod: 'in_call_chat',
          consentAgreed: true,
          strictConsentPolicy: badPolicy as unknown as boolean,
        }),
      ).toBeNull();
    }

    // Malformed top-level inputs or non-string fields return deterministic blockers without throwing.
    for (const badInput of [null, undefined, 'Standup', 42, true, []]) {
      expect(consentBlocker(badInput as unknown as ConsentBlockerInput)).toBe('title');
    }
    for (const badTitle of [null, undefined, 123, {}, []]) {
      expect(
        consentBlocker({
          title: badTitle as unknown as string,
          consentMethod: 'in_call_chat',
          consentAgreed: true,
        }),
      ).toBe('title');
    }
    for (const badMethod of [null, undefined, 123, {}, 'toString', 'constructor', '__proto__']) {
      expect(
        consentBlocker({
          title: 'Standup',
          consentMethod: badMethod as unknown as string,
          consentAgreed: true,
        }),
      ).toBe('consentMethod');
    }
  });

  it('rejects lone UTF-16 surrogates, Hangul/Braille/Mongolian/CGJ/interlinear fillers, prototype-inherited flags, and throwing getters (#10777)', () => {
    type ConsentBlockerInput = Parameters<typeof consentBlocker>[0];

    // Expanded Unicode filler, separator, interlinear annotation, and lone-surrogate-only titles fail closed with 'title'.
    for (const fillerOrSurrogateTitle of [
      '\u034F',
      '\u115F',
      '\u1160',
      '\u180B',
      '\u180C',
      '\u180D',
      '\u180E',
      '\u2028',
      '\u2029',
      '\u2800',
      '\u3164',
      '\uFFA0',
      '\uFFF9',
      '\uFFFA',
      '\uFFFB',
      '\uD83D',
      '\uDC00',
      '\uDC00\uD83D',
      '\uD83D\u200B\uDE80',
      ' \u2800\u3164\uFFA0\u115F\u1160\u034F\u180B\u180E\u2028\u2029\uFFF9\uFFFB\uD83D\t ',
    ]) {
      expect(consentBlocker({ title: fillerOrSurrogateTitle, consentMethod: 'in_call_chat', consentAgreed: true })).toBe('title');
    }

    // Valid surrogate pairs (emoji) and visible text mixed with fillers or lone surrogates remain accepted.
    expect(consentBlocker({ title: '🚀', consentMethod: 'in_call_chat', consentAgreed: true })).toBeNull();
    expect(consentBlocker({ title: '\u2800\u3164Họp\uD83D tuần\uFFF9', consentMethod: 'in_call_chat', consentAgreed: true })).toBeNull();

    // Prototype-inherited consentAgreed, title, and consentMethod cannot bypass consentBlocker.
    const inheritedAgreed = Object.assign(Object.create({ consentAgreed: true }), {
      title: 'Standup',
      consentMethod: 'in_call_chat',
    }) as ConsentBlockerInput;
    expect(consentBlocker(inheritedAgreed)).toBe('consentAgreed');

    const inheritedTitle = Object.assign(Object.create({ title: 'Standup' }), {
      consentMethod: 'in_call_chat',
      consentAgreed: true,
    }) as ConsentBlockerInput;
    expect(consentBlocker(inheritedTitle)).toBe('title');

    const inheritedMethod = Object.assign(Object.create({ consentMethod: 'in_call_chat' }), {
      title: 'Standup',
      consentAgreed: true,
    }) as ConsentBlockerInput;
    expect(consentBlocker(inheritedMethod)).toBe('consentMethod');

    // Inherited strictConsentPolicy is ignored (defaults to false when own property is absent; own strict flag wins).
    const inheritedStrictProto = Object.assign(Object.create({ strictConsentPolicy: true }), {
      title: 'Standup',
      consentMethod: 'told_at_start',
      consentAgreed: true,
    }) as ConsentBlockerInput;
    expect(consentBlocker(inheritedStrictProto)).toBeNull();

    const inheritedNonStrictWithOwnStrict = Object.assign(Object.create({ strictConsentPolicy: false }), {
      title: 'Standup',
      consentMethod: 'told_at_start',
      consentAgreed: true,
      strictConsentPolicy: true,
    }) as ConsentBlockerInput;
    expect(consentBlocker(inheritedNonStrictWithOwnStrict)).toBe('consentMethod');

    // Null-prototype objects with own valid properties pass cleanly.
    const nullProtoValid = Object.assign(Object.create(null), {
      title: 'Họp giao ban',
      consentMethod: 'in_call_chat',
      consentAgreed: true,
      strictConsentPolicy: true,
    }) as ConsentBlockerInput;
    expect(consentBlocker(nullProtoValid)).toBeNull();

    // Explicit own strictConsentPolicy: undefined keeps non-strict default.
    expect(
      consentBlocker({
        title: 'Standup',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        strictConsentPolicy: undefined,
      }),
    ).toBeNull();

    // Throwing getters on any property fail closed without throwing.
    const throwingTitle = {
      get title(): string {
        throw new Error('title boom');
      },
      consentMethod: 'in_call_chat',
      consentAgreed: true,
    };
    expect(consentBlocker(throwingTitle)).toBe('title');

    const throwingMethod = {
      title: 'Standup',
      get consentMethod(): string {
        throw new Error('method boom');
      },
      consentAgreed: true,
    };
    expect(consentBlocker(throwingMethod)).toBe('consentMethod');

    const throwingStrictTold = {
      title: 'Standup',
      consentMethod: 'told_at_start',
      consentAgreed: true,
      get strictConsentPolicy(): boolean {
        throw new Error('strict boom');
      },
    };
    expect(consentBlocker(throwingStrictTold)).toBe('consentMethod');

    const throwingStrictWritten = {
      title: 'Standup',
      consentMethod: 'in_call_chat',
      consentAgreed: true,
      get strictConsentPolicy(): boolean {
        throw new Error('strict boom');
      },
    };
    expect(consentBlocker(throwingStrictWritten)).toBeNull();

    const throwingAgreed = {
      title: 'Standup',
      consentMethod: 'in_call_chat',
      get consentAgreed(): boolean {
        throw new Error('agreed boom');
      },
    };
    expect(consentBlocker(throwingAgreed)).toBe('consentAgreed');

    const revoked = Proxy.revocable(
      { title: 'Standup', consentMethod: 'in_call_chat', consentAgreed: true },
      {},
    );
    revoked.revoke();
    expect(consentBlocker(revoked.proxy)).toBe('title');
  });
});

describe('formatCaptureAlreadyRunning', () => {
  it('tells the person that their own desktop capture that stopped suddenly ends by itself, and only for a desktop holder (#5830)', () => {
    const since = '2026-11-24T09:00:00.000Z';
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since }, 'vi')).toContain('khoảng 90 giây');
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since }, 'en')).toContain('about 90 seconds');
    for (const kind of ['extension', 'app'] as const) {
      expect(formatCaptureAlreadyRunning({ kind, since }, 'vi')).not.toContain('90 giây');
      expect(formatCaptureAlreadyRunning({ kind, since }, 'en')).not.toContain('90 seconds');
    }
  });

  it('renders desktop, extension, and app capture holders cleanly in vi and en without leaking names', () => {
    const since = '2026-11-24T08:30:00.000Z';
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since }, 'vi')).toContain('Ứng dụng Ludy Desktop đang ghi cuộc họp này từ ');
    expect(formatCaptureAlreadyRunning({ kind: 'extension', since }, 'vi')).toContain('Tiện ích Ludy đang ghi cuộc họp này từ ');
    expect(formatCaptureAlreadyRunning({ kind: 'app', since }, 'vi')).toContain('Ứng dụng Ludy đang ghi cuộc họp này từ ');

    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since }, 'en')).toContain('Ludy Desktop has been recording this meeting since ');
    expect(formatCaptureAlreadyRunning({ kind: 'extension', since }, 'en')).toContain('The Ludy extension has been recording this meeting since ');
    expect(formatCaptureAlreadyRunning({ kind: 'app', since }, 'en')).toContain('The Ludy app has been recording this meeting since ');
  });

  it("tells the recorder's own other capture as theirs, with the restart hint only for a desktop one (#5917)", () => {
    const since = '2026-12-02T07:02:00.000Z';
    expect(formatCaptureAlreadyRunning({ kind: 'extension', since, own: true }, 'en')).toContain('You are already recording a meeting (The Ludy extension, since ');
    expect(formatCaptureAlreadyRunning({ kind: 'extension', since, own: true }, 'en')).not.toContain('90 seconds');
    expect(formatCaptureAlreadyRunning({ kind: 'app', since, own: true }, 'vi')).toContain('Bạn đang ghi một cuộc họp bằng Ứng dụng Ludy từ ');
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since, own: true }, 'en')).toContain('about 90 seconds');
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since, own: true }, 'vi')).toContain('khoảng 90 giây');
    expect(parseCaptureHeld({ kind: 'app', since, own: true })).toEqual({ kind: 'app', since, own: true });
    expect(parseCaptureHeld({ kind: 'app', since, own: false })).toEqual({ kind: 'app', since });
  });

  it('falls back cleanly when details are missing or invalid', () => {
    expect(formatCaptureAlreadyRunning(null, 'vi')).toContain('Cuộc họp này đang được ghi ở một nơi khác');
    expect(formatCaptureAlreadyRunning(null, 'en')).toContain('already being recorded somewhere else');
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: 'not-a-date' }, 'en')).toContain('already being recorded somewhere else');
  });

  it('never throws, leaks undefined/prototype methods, or formats 1970 on malformed details or languages (#10353)', () => {
    type DetailsArg = Parameters<typeof formatCaptureAlreadyRunning>[0];
    type LangArg = Parameters<typeof formatCaptureAlreadyRunning>[1];
    const validSince = '2026-11-24T09:00:00.000Z';

    // Invalid or prototype languages fall back to Vietnamese without throwing.
    for (const badLang of ['fr', '', null, 'toString', 'constructor', '__proto__', 123]) {
      const msg = formatCaptureAlreadyRunning({ kind: 'desktop', since: validSince }, badLang as unknown as LangArg);
      expect(msg).toContain('Ứng dụng Ludy Desktop đang ghi cuộc họp này từ ');
      expect(msg).not.toContain('undefined');
      expect(formatCaptureAlreadyRunning(null, badLang as unknown as LangArg)).toContain('Cuộc họp này đang được ghi ở một nơi khác');
    }

    // Non-object details fall back cleanly.
    for (const badDetails of [undefined, 'desktop', 42, true, []]) {
      expect(formatCaptureAlreadyRunning(badDetails as unknown as DetailsArg, 'en')).toContain('already being recorded somewhere else');
      expect(formatCaptureAlreadyRunning(badDetails as unknown as DetailsArg, 'vi')).toContain('Cuộc họp này đang được ghi ở một nơi khác');
    }

    // Empty, whitespace, null, numeric, or non-string since values never coerce to Unix epoch 1970.
    for (const badSince of ['', '   ', null, undefined, 0, 123456, false, {}, []]) {
      const enMsg = formatCaptureAlreadyRunning({ kind: 'desktop', since: badSince } as unknown as DetailsArg, 'en');
      const viMsg = formatCaptureAlreadyRunning({ kind: 'desktop', since: badSince } as unknown as DetailsArg, 'vi');
      expect(enMsg).toContain('already being recorded somewhere else');
      expect(enMsg).not.toContain('1970');
      expect(viMsg).toContain('Cuộc họp này đang được ghi ở một nơi khác');
      expect(viMsg).not.toContain('1970');
    }

    // Unknown, non-string, or Object.prototype kind values fall back cleanly without interpolating undefined or native code.
    for (const badKind of ['unknown', '', null, undefined, 123, 'toString', 'constructor', '__proto__', 'valueOf']) {
      const enMsg = formatCaptureAlreadyRunning({ kind: badKind, since: validSince } as unknown as DetailsArg, 'en');
      const viMsg = formatCaptureAlreadyRunning({ kind: badKind, since: validSince } as unknown as DetailsArg, 'vi');
      expect(enMsg).toContain('already being recorded somewhere else');
      expect(enMsg).not.toContain('undefined');
      expect(enMsg).not.toContain('function');
      expect(viMsg).toContain('Cuộc họp này đang được ghi ở một nơi khác');
      expect(viMsg).not.toContain('undefined');
      expect(viMsg).not.toContain('function');
    }

    // Non-boolean own values do not match own === true.
    const nonBoolOwn = formatCaptureAlreadyRunning({ kind: 'app', since: validSince, own: 'true' } as unknown as DetailsArg, 'en');
    expect(nonBoolOwn).toContain('The Ludy app has been recording this meeting since ');
    expect(nonBoolOwn).not.toContain('You are already recording');
  });

  it('validates strict Gregorian ISO-8601 timestamps, blocks prototype/throwing reads, and uses explicit vi-VN/en-US locale with throw fallback (#10777)', () => {
    type DetailsArg = Parameters<typeof formatCaptureAlreadyRunning>[0];
    const validSince = '2026-11-24T09:00:00.000Z';

    // Impossible Gregorian rollover dates and non-ISO date strings fall back to generic conflict copy.
    for (const badSince of [
      '2026-02-31T10:00:00Z',
      '2026-02-29T10:00:00Z',
      '2100-02-29T10:00:00Z',
      '2026-04-31T10:00:00Z',
      '2026-13-01T10:00:00Z',
      '0050-01-01T10:00:00Z',
      '2026-11-24T24:00:00Z',
      '2026-11-24T10:60:00Z',
      '2026-11-24T10:00:60Z',
      '2026-11-24T10:00:00+25:00',
      '2026-11-24T10:00:00+07:60',
      '2026-11-24T10:00:00',
      '2026-11-24',
      '2026-11-24 09:00:00Z',
      '2026-11-24T09:00:00+0700',
      'Nov 24, 2026 09:00:00 GMT',
      'Tue, 24 Nov 2026 09:00:00 GMT',
      '2026/11/24 09:00:00',
      `${' '.repeat(70)}2026-11-24T09:00:00Z`,
    ]) {
      expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: badSince }, 'en')).toBe(
        'This meeting is already being recorded somewhere else. Use that recording, or stop it before recording again.',
      );
      expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: badSince }, 'vi')).toBe(
        'Cuộc họp này đang được ghi ở một nơi khác. Hãy dùng bản ghi đó, hoặc dừng nó trước khi ghi lại.',
      );
    }

    // Valid Gregorian leap-year dates, +/-HH:MM timezone offsets, and fractional/minute ISO timestamps succeed.
    for (const goodSince of [
      '2024-02-29T10:00:00Z',
      '2000-02-29T10:00:00Z',
      '2026-11-24T16:00:00+07:00',
      '2026-11-24T04:00:00-05:00',
      '2026-11-24T09:00:00.123456Z',
      '2026-11-24T09:00Z',
    ]) {
      expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: goodSince }, 'en')).toContain(
        'Ludy Desktop has been recording this meeting since ',
      );
      expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: goodSince }, 'vi')).toContain(
        'Ứng dụng Ludy Desktop đang ghi cuộc họp này từ ',
      );
    }

    // Positive and negative UTC offsets resolve to the exact same instant as Z.
    const expectedUtcEn = formatCaptureAlreadyRunning({ kind: 'desktop', since: validSince }, 'en');
    const expectedUtcVi = formatCaptureAlreadyRunning({ kind: 'desktop', since: validSince }, 'vi');
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: '2026-11-24T16:00:00+07:00' }, 'en')).toBe(expectedUtcEn);
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: '2026-11-24T04:00:00-05:00' }, 'en')).toBe(expectedUtcEn);
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: '2026-11-24T16:00:00+07:00' }, 'vi')).toBe(expectedUtcVi);
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: '2026-11-24T04:00:00-05:00' }, 'vi')).toBe(expectedUtcVi);

    // Prototype-inherited own cannot forge details.own; inherited kind/since fall back cleanly.
    const inheritedOwn = Object.assign(Object.create({ own: true }), {
      kind: 'desktop',
      since: validSince,
    }) as DetailsArg;
    const inheritedOwnEn = formatCaptureAlreadyRunning(inheritedOwn, 'en');
    expect(inheritedOwnEn).toContain('Ludy Desktop has been recording this meeting since ');
    expect(inheritedOwnEn).not.toContain('You are already recording');

    const inheritedKind = Object.assign(Object.create({ kind: 'desktop' }), {
      since: validSince,
    }) as DetailsArg;
    expect(formatCaptureAlreadyRunning(inheritedKind, 'en')).toContain('already being recorded somewhere else');

    const inheritedSince = Object.assign(Object.create({ since: validSince }), {
      kind: 'desktop',
    }) as DetailsArg;
    expect(formatCaptureAlreadyRunning(inheritedSince, 'vi')).toContain('đang được ghi ở một nơi khác');

    // Null-prototype details object with own properties works cleanly.
    const nullProtoDetails = Object.assign(Object.create(null), {
      kind: 'app',
      since: validSince,
      own: true,
    }) as DetailsArg;
    expect(formatCaptureAlreadyRunning(nullProtoDetails, 'en')).toContain(
      'You are already recording a meeting (The Ludy app, since ',
    );

    // Throwing getters on since, kind, or own, and revoked Proxy fall back cleanly without throwing.
    const throwingSince = {
      kind: 'desktop',
      get since(): string {
        throw new Error('since boom');
      },
    } as unknown as DetailsArg;
    expect(formatCaptureAlreadyRunning(throwingSince, 'en')).toContain('already being recorded somewhere else');

    const throwingKind = {
      get kind(): string {
        throw new Error('kind boom');
      },
      since: validSince,
    } as unknown as DetailsArg;
    expect(formatCaptureAlreadyRunning(throwingKind, 'vi')).toContain('đang được ghi ở một nơi khác');

    const throwingOwn = {
      kind: 'desktop',
      since: validSince,
      get own(): true {
        throw new Error('own boom');
      },
    } as unknown as DetailsArg;
    expect(formatCaptureAlreadyRunning(throwingOwn, 'en')).toContain('already being recorded somewhere else');

    const revokedDetails = Proxy.revocable({ kind: 'desktop' as const, since: validSince }, {});
    revokedDetails.revoke();
    expect(formatCaptureAlreadyRunning(revokedDetails.proxy, 'vi')).toContain('đang được ghi ở một nơi khác');

    // Explicit locale ('vi-VN' vs 'en-US') is passed to toLocaleTimeString.
    const localeSpy = vi.spyOn(Date.prototype, 'toLocaleTimeString');
    try {
      formatCaptureAlreadyRunning({ kind: 'desktop', since: validSince }, 'vi');
      expect(localeSpy).toHaveBeenLastCalledWith('vi-VN', { hour: '2-digit', minute: '2-digit' });

      formatCaptureAlreadyRunning({ kind: 'desktop', since: validSince }, 'en');
      expect(localeSpy).toHaveBeenLastCalledWith('en-US', { hour: '2-digit', minute: '2-digit' });
    } finally {
      localeSpy.mockRestore();
    }

    // If toLocaleTimeString throws or returns blank output, fall back cleanly to generic conflict wording.
    const throwSpy = vi.spyOn(Date.prototype, 'toLocaleTimeString').mockImplementation(() => {
      throw new RangeError('broken ICU locale');
    });
    try {
      expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: validSince, own: true }, 'en')).toBe(
        'This meeting is already being recorded somewhere else. Use that recording, or stop it before recording again.',
      );
      expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: validSince, own: true }, 'vi')).toBe(
        'Cuộc họp này đang được ghi ở một nơi khác. Hãy dùng bản ghi đó, hoặc dừng nó trước khi ghi lại.',
      );
    } finally {
      throwSpy.mockRestore();
    }

    const blankSpy = vi.spyOn(Date.prototype, 'toLocaleTimeString').mockReturnValue('   ');
    try {
      expect(formatCaptureAlreadyRunning({ kind: 'app', since: validSince }, 'en')).toBe(
        'This meeting is already being recorded somewhere else. Use that recording, or stop it before recording again.',
      );
    } finally {
      blankSpy.mockRestore();
    }
  });
});

describe('UI bundle allowlist, CSP, contrast & strict origin matching', () => {
  it('enforces exact origin matching and rejects sibling-prefix traversal or unlisted files', () => {
    expect(isExpectedUiOrigin('ludy-desktop://ui')).toBe(true);
    expect(isExpectedUiOrigin('ludy-desktop://ui/consent.html')).toBe(true);
    expect(isExpectedUiOrigin('ludy-desktop://ui_evil/consent.html')).toBe(false);
    expect(isExpectedUiOrigin('ludy-desktop://user@ui/consent.html')).toBe(false);
    expect(isExpectedUiOrigin('https://ui/consent.html')).toBe(false);

    const uiRoot = fileURLToPath(new URL('../src/capture/ui', import.meta.url));
    for (const name of Object.keys(UI_BUNDLE_MIME)) {
      const resolved = resolveUiBundleFile(uiRoot, `ludy-desktop://ui/${name}`);
      expect(resolved).toEqual({ path: join(uiRoot, name), mimeType: UI_BUNDLE_MIME[name] });
    }
    expect(resolveUiBundleFile(uiRoot, 'ludy-desktop://ui_extra/consent.html')).toBeNull();
    expect(resolveUiBundleFile(uiRoot, 'ludy-desktop://ui/')).toBeNull();
    expect(resolveUiBundleFile(uiRoot, 'ludy-desktop://ui/../package.json')).toBeNull();
    expect(resolveUiBundleFile(uiRoot, 'ludy-desktop://ui/%2e%2e/main.ts')).toBeNull();
    expect(resolveUiBundleFile(uiRoot, 'ludy-desktop://ui/unknown.js')).toBeNull();
    expect(resolveUiBundleFile(uiRoot, 'ludy-desktop://ui/consent.HTML')).toBeNull();
    expect(resolveUiBundleFile(uiRoot, 'ludy-desktop://ui/consent.html?q=1')).toBeNull();
  });

  it('uses strict style-src CSP without inline styles and meets WCAG AA dark-mode contrast', () => {
    expect(UI_CSP).toContain("style-src 'self'");
    expect(UI_CSP).toContain("base-uri 'none'");
    expect(UI_CSP).toContain("form-action 'none'");
    expect(UI_CSP).not.toContain('unsafe-inline');

    const consentHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/consent.html', import.meta.url)), 'utf8');
    expect(consentHtml).not.toMatch(/\sstyle=/);
    expect(consentHtml).not.toContain('#2585');
    expect(consentHtml).not.toContain('bản nháp chờ luật sư');
    expect(consentHtml).toContain('Thông báo mẫu để đọc hoặc dán vào khung chat');
    expect(consentHtml).toContain('https://meet.google.com/... hoặc https://zoom.us/j/...');
    expect(consentHtml).toContain('<div id="fallback-box" class="warning-box hidden">');
    expect(consentHtml).toContain('<span id="fallback-text" role="alert"></span>');
    expect(consentHtml).not.toMatch(/role="alert"[^>]*aria-live="polite"/);

    const css = readFileSync(fileURLToPath(new URL('../src/capture/ui/styles.css', import.meta.url)), 'utf8');
    expect(css).toContain('--accent: oklch(0.75 0.13 293);');
    expect(css).toContain('--danger-fill: oklch(0.56 0.2 25);');
    expect(css).toContain('.sub-header');
    expect(css).toContain('.sub-card');

    for (const file of ['quick-add.html', 'settings.html'] as const) {
      const html = readFileSync(fileURLToPath(new URL(`../src/capture/ui/${file}`, import.meta.url)), 'utf8');
      expect(html).not.toMatch(/\sstyle=/);
      expect(html).toContain('class="sub-header"');
    }
  });

  it('verifies main-frame identity and expected UI origin in isWindowMainFrameSender for consent, pill, quick-add, and settings windows', () => {
    const makeWindow = (id: number, url: string | undefined, destroyed = false): { win: IpcTargetWindowLike; mainFrame: IpcFrameLike } => {
      const mainFrame: IpcFrameLike = { url };
      return {
        mainFrame,
        win: {
          isDestroyed: () => destroyed,
          webContents: { id, mainFrame },
        },
      };
    };

    for (const page of ['consent.html', 'pill.html', 'quick-add.html', 'settings.html']) {
      const { win, mainFrame } = makeWindow(10, `${CAPTURE_UI_SPECS.origin}/${page}`);
      expect(isWindowMainFrameSender({ sender: { id: 10 }, senderFrame: mainFrame }, win, CAPTURE_UI_SPECS.origin)).toBe(true);
    }

    const consent = makeWindow(21, `${CAPTURE_UI_SPECS.origin}/consent.html`);
    const pill = makeWindow(22, `${CAPTURE_UI_SPECS.origin}/pill.html`);

    // Null or destroyed windows are rejected.
    expect(isWindowMainFrameSender({ sender: { id: 21 }, senderFrame: consent.mainFrame }, null, CAPTURE_UI_SPECS.origin)).toBe(false);
    const destroyedConsent = makeWindow(21, `${CAPTURE_UI_SPECS.origin}/consent.html`, true);
    expect(isWindowMainFrameSender({ sender: { id: 21 }, senderFrame: destroyedConsent.mainFrame }, destroyedConsent.win, CAPTURE_UI_SPECS.origin)).toBe(false);

    // Mismatched sender webContents id is rejected.
    expect(isWindowMainFrameSender({ sender: { id: 999 }, senderFrame: consent.mainFrame }, consent.win, CAPTURE_UI_SPECS.origin)).toBe(false);
    expect(isWindowMainFrameSender({ sender: { id: 21 }, senderFrame: pill.mainFrame }, pill.win, CAPTURE_UI_SPECS.origin)).toBe(false);

    // Missing senderFrame (navigated/destroyed frame) or null mainFrame is rejected.
    expect(isWindowMainFrameSender({ sender: { id: 21 }, senderFrame: null }, consent.win, CAPTURE_UI_SPECS.origin)).toBe(false);
    expect(isWindowMainFrameSender({ sender: { id: 22 }, senderFrame: null }, pill.win, CAPTURE_UI_SPECS.origin)).toBe(false);
    const nullMainFrameWin: IpcTargetWindowLike = {
      isDestroyed: () => false,
      webContents: { id: 23, mainFrame: null },
    };
    expect(isWindowMainFrameSender({ sender: { id: 23 }, senderFrame: null }, nullMainFrameWin, CAPTURE_UI_SPECS.origin)).toBe(false);
    expect(
      isWindowMainFrameSender(
        { sender: { id: 23 }, senderFrame: { url: `${CAPTURE_UI_SPECS.origin}/consent.html` } },
        nullMainFrameWin,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);

    // Subframe (different frame object, even with identical expected-origin URL) is rejected.
    const consentSubframe: IpcFrameLike = { url: `${CAPTURE_UI_SPECS.origin}/consent.html` };
    const pillSubframe: IpcFrameLike = { url: `${CAPTURE_UI_SPECS.origin}/pill.html` };
    expect(isWindowMainFrameSender({ sender: { id: 21 }, senderFrame: consentSubframe }, consent.win, CAPTURE_UI_SPECS.origin)).toBe(false);
    expect(isWindowMainFrameSender({ sender: { id: 22 }, senderFrame: pillSubframe }, pill.win, CAPTURE_UI_SPECS.origin)).toBe(false);

    // Foreign, malformed, or unexpected origins on mainFrame are rejected.
    for (const badUrl of [
      undefined,
      '',
      'about:blank',
      'https://evil.example/consent.html',
      'file:///consent.html',
      'ludy-desktop://ui_evil/pill.html',
      'ludy-desktop://user:pass@ui/consent.html',
      'ludy-desktop://ui:8080/pill.html',
    ]) {
      const foreign = makeWindow(30, badUrl);
      expect(isWindowMainFrameSender({ sender: { id: 30 }, senderFrame: foreign.mainFrame }, foreign.win, CAPTURE_UI_SPECS.origin)).toBe(false);
    }

    // Main process wires all four interactive desktop windows through isWindowMainFrameSender.
    const mainSrc = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');
    expect(mainSrc).toContain('isWindowMainFrameSender(ev, consentWindow, CAPTURE_UI_SPECS.origin)');
    expect(mainSrc).toContain('isWindowMainFrameSender(ev, pillWindow, CAPTURE_UI_SPECS.origin)');
    expect(mainSrc).toContain('isWindowMainFrameSender(ev, quickAddWindow, CAPTURE_UI_SPECS.origin)');
    expect(mainSrc).toContain('isWindowMainFrameSender(ev, settingsWindow, CAPTURE_UI_SPECS.origin)');
  });
});

describe('consent-ui agenda event selection without id', () => {
  it('populates agenda events without ev.id, prefills titleInput, and sends agendaId only when present', async () => {
    interface FakeOption {
      value: string;
      textContent: string;
      dataset: Record<string, string>;
    }
    type Listener = (ev: { preventDefault(): void; key?: string }) => void;
    const makeEl = () => {
      const listeners = new Map<string, Listener[]>();
      const classes = new Set<string>();
      const children: FakeOption[] = [];
      let curValue = '';
      return {
        value: '',
        textContent: '',
        checked: false,
        disabled: false,
        dataset: {} as Record<string, string>,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          has: (c: string) => classes.has(c),
        },
        set innerHTML(_v: string) {
          children.length = 0;
        },
        appendChild(opt: FakeOption) {
          children.push(opt);
        },
        get options() {
          return children;
        },
        get selectedOptions() {
          return children.filter((c) => c.value === curValue);
        },
        get selectedIndexValue() {
          return curValue;
        },
        set selectValue(v: string) {
          curValue = v;
        },
        focus() {},
        addEventListener(type: string, cb: Listener) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string) {
          for (const cb of listeners.get(type) ?? []) cb({ preventDefault() {} });
        },
      };
    };

    const byId = new Map<string, ReturnType<typeof makeEl>>();
    for (const id of [
      'heading',
      'consent-form',
      'window-select',
      'agenda-wrap',
      'agenda-select',
      'suggest-box',
      'suggest-title',
      'suggest-detail',
      'suggest-yes',
      'suggest-no',
      'agenda-hint',
      'title-input',
      'join-url-input',
      'consent-method',
      'notice-text',
      'lang-toggle',
      'copy-notice',
      'copy-status',
      'consent-agreed',
      'live-notes',
      'fallback-box',
      'fallback-text',
      'fallback-confirm',
      'error-box',
      'refresh-btn',
      'cancel-btn',
      'submit-btn',
    ]) {
      byId.set(id, makeEl());
    }
    const agendaEl = byId.get('agenda-select')!;
    Object.defineProperty(agendaEl, 'value', {
      get: () => agendaEl.selectedIndexValue,
      set: (v: string) => {
        agendaEl.selectValue = v;
      },
    });
    const winEl = byId.get('window-select')!;
    Object.defineProperty(winEl, 'value', {
      get: () => winEl.selectedIndexValue,
      set: (v: string) => {
        winEl.selectValue = v;
      },
    });

    const submitted: Array<Record<string, unknown>> = [];
    const initialState: ConsentViewState = {
      busy: false,
      error: null,
      systemFallbackRequired: false,
      windows: [],
      agendaEnabled: true,
      agendaEvents: [
        { id: 'ag-1', title: 'Weekly Review', startsAt: '2026-11-24T09:00:00.000Z', endsAt: '2026-11-24T10:00:00.000Z', joinHost: 'meet.google.com' },
        { title: 'Adhoc Sync Without ID', startsAt: '2026-11-24T10:30:00.000Z', endsAt: '2026-11-24T11:00:00.000Z', joinHost: null },
      ],
      noticeVersion: RECORDING_NOTICE.version,
      noticeText: RECORDING_NOTICE.text,
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      const winListeners = new Map<string, Listener[]>();
      g.document = {
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: () => ({ value: '', textContent: '', dataset: {} }),
      };
      g.window = {
        ludyDesktopBridge: {
          consentInit: async () => initialState,
          consentRefreshWindows: async () => [],
          consentRefreshAgenda: async () => ({ events: [...initialState.agendaEvents], suggestedId: null }),
          consentCopyNotice: async () => undefined,
          consentStart: async (draft: Record<string, unknown>) => {
            submitted.push(draft);
            return { ok: true };
          },
          consentCancel: async () => undefined,
          onConsentState: () => () => undefined,
        },
        addEventListener: (type: string, cb: Listener) => {
          const list = winListeners.get(type) ?? [];
          list.push(cb);
          winListeners.set(type, list);
        },
      };

      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(agendaEl.options).toHaveLength(3);
      expect(agendaEl.options[2]?.dataset.title).toBe('Adhoc Sync Without ID');

      // Pick event WITHOUT ev.id -> titleInput prefills, submit omits agendaId.
      agendaEl.value = '1';
      agendaEl.dispatch('change');
      expect(byId.get('title-input')!.value).toBe('Adhoc Sync Without ID');

      byId.get('consent-method')!.value = 'told_at_start';
      byId.get('consent-agreed')!.checked = true;
      byId.get('consent-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(submitted[0]?.title).toBe('Adhoc Sync Without ID');
      expect('agendaId' in submitted[0]!).toBe(false);

      // Pick event WITH ev.id -> clear title, prefill, submit includes agendaId: 'ag-1'.
      byId.get('title-input')!.value = '';
      agendaEl.value = '0';
      agendaEl.dispatch('change');
      expect(byId.get('title-input')!.value).toBe('Weekly Review');
      byId.get('consent-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(submitted[1]?.agendaId).toBe('ag-1');
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('enforces strictConsentPolicy, dedupes macOS app names, clears copy status on toggle, validates joinUrl, and preserves fallbackConfirm', async () => {
    interface FakeOption {
      value: string;
      textContent: string;
      hidden?: boolean;
      disabled?: boolean;
      dataset: Record<string, string>;
      remove?: () => void;
    }
    type Listener = (ev: { preventDefault(): void; key?: string }) => void;
    const makeEl = () => {
      const listeners = new Map<string, Listener[]>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      const children: FakeOption[] = [];
      let curValue = '';
      let focused = false;
      return {
        value: '',
        textContent: '',
        checked: false,
        disabled: false,
        focused: () => focused,
        resetFocus: () => {
          focused = false;
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        removeAttribute: (k: string) => attrs.delete(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        dataset: {} as Record<string, string>,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        set innerHTML(_v: string) {
          children.length = 0;
        },
        appendChild(opt: FakeOption) {
          children.push(opt);
        },
        insertBefore(opt: FakeOption) {
          children.unshift(opt);
        },
        get firstChild() {
          return children[0] ?? null;
        },
        get options() {
          return children;
        },
        get selectedOptions() {
          return children.filter((c) => c.value === curValue);
        },
        get selectValue() {
          return curValue;
        },
        set selectValue(v: string) {
          curValue = v;
        },
        focus() {
          focused = true;
        },
        addEventListener(type: string, cb: Listener) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string) {
          for (const cb of listeners.get(type) ?? []) cb({ preventDefault() {} });
        },
      };
    };

    const byId = new Map<string, ReturnType<typeof makeEl>>();
    for (const id of [
      'heading',
      'consent-form',
      'window-select',
      'agenda-wrap',
      'agenda-select',
      'suggest-box',
      'suggest-title',
      'suggest-detail',
      'suggest-yes',
      'suggest-no',
      'agenda-hint',
      'title-input',
      'join-url-input',
      'consent-method',
      'notice-text',
      'lang-toggle',
      'copy-notice',
      'copy-status',
      'consent-agreed',
      'live-notes',
      'fallback-box',
      'fallback-text',
      'fallback-confirm',
      'error-box',
      'refresh-btn',
      'cancel-btn',
      'submit-btn',
    ]) {
      byId.set(id, makeEl());
    }
    for (const [elId] of [['window-select'], ['agenda-select'], ['consent-method']] as const) {
      const el = byId.get(elId)!;
      Object.defineProperty(el, 'value', {
        get: () => el.selectValue,
        set: (v: string) => {
          el.selectValue = v;
        },
      });
    }
    const consentSelect = byId.get('consent-method')!;
    const makeMethodOpt = (value: string): FakeOption => {
      const opt: FakeOption = {
        value,
        textContent: value,
        dataset: {},
        remove: () => {
          const idx = consentSelect.options.indexOf(opt);
          if (idx >= 0) consentSelect.options.splice(idx, 1);
        },
      };
      return opt;
    };
    consentSelect.appendChild(makeMethodOpt('told_at_start'));
    consentSelect.appendChild(makeMethodOpt('in_call_chat'));
    consentSelect.value = 'told_at_start';

    let pushState: (s: ConsentViewState) => void = () => {};
    let startResult: { ok: boolean; error?: string } = { ok: false, error: 'Lỗi từ máy chủ' };
    let startCalls = 0;

    const baseState: ConsentViewState = {
      busy: false,
      error: null,
      systemFallbackRequired: false,
      strictConsentPolicy: true,
      windows: [
        { hwnd: '1', pid: 101, client: 'zoom', appName: 'Zoom', title: 'Zoom' },
        { hwnd: '2', pid: 202, client: 'slack', appName: 'Slack', title: 'Standup' },
      ],
      agendaEnabled: false,
      agendaEvents: [],
      noticeVersion: RECORDING_NOTICE.version,
      noticeText: RECORDING_NOTICE.text,
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = {
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: () => ({ value: '', textContent: '', dataset: {} }),
      };
      g.window = {
        ludyDesktopBridge: {
          consentInit: async () => baseState,
          consentRefreshWindows: async () => [...baseState.windows],
          consentRefreshAgenda: async () => ({ events: [], suggestedId: null }),
          consentCopyNotice: async () => undefined,
          consentStart: async () => {
            startCalls += 1;
            return startResult;
          },
          consentCancel: async () => undefined,
          onConsentState: (cb: (s: ConsentViewState) => void) => {
            pushState = cb;
            return () => undefined;
          },
        },
        addEventListener: () => undefined,
      };

      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Strict policy removed told_at_start and switched selection away from it.
      expect(consentSelect.options.map((o) => o.value)).toEqual(['in_call_chat']);
      expect(consentSelect.value).toBe('in_call_chat');

      // macOS dropdown dedupes "Zoom: Zoom" -> "Zoom" while keeping "Slack: Standup".
      expect(byId.get('window-select')!.options.map((o) => o.textContent)).toEqual([
        'Zoom',
        'Slack: Standup',
        'Ghi âm trực tiếp (Micro)',
      ]);

      // Copy then toggle language clears #copy-status.
      byId.get('copy-notice')!.dispatch('click');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(byId.get('copy-status')!.textContent).not.toBe('');
      byId.get('lang-toggle')!.dispatch('click');
      expect(byId.get('copy-status')!.textContent).toBe('');

      // fallbackConfirm stays checked across unrelated errors, resets only when audio source changes.
      byId.get('fallback-confirm')!.checked = true;
      pushState({ ...baseState, systemFallbackRequired: false, error: 'Sự kiện hết hạn' });
      expect(byId.get('fallback-confirm')!.checked).toBe(true);
      byId.get('window-select')!.value = 'mic-only';
      byId.get('window-select')!.dispatch('change');
      expect(byId.get('fallback-confirm')!.checked).toBe(false);

      // Invalid join URL blocks submit with aria-invalid + focus.
      byId.get('title-input')!.value = 'Quarterly Review';
      byId.get('consent-agreed')!.checked = true;
      byId.get('join-url-input')!.value = 'http://insecure.example/meet';
      byId.get('consent-form')!.dispatch('submit');
      expect(startCalls).toBe(0);
      expect(byId.get('join-url-input')!.getAttribute('aria-invalid')).toBe('true');
      expect(byId.get('join-url-input')!.focused()).toBe(true);

      // Valid join URL calls consentStart and renders { ok: false, error } in #error-box.
      byId.get('join-url-input')!.value = 'https://meet.google.com/abc-defg-hij';
      startResult = { ok: false, error: 'Lỗi từ máy chủ' };
      byId.get('consent-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(startCalls).toBe(1);
      expect(byId.get('error-box')!.textContent).toBe('Lỗi từ máy chủ');
      expect(byId.get('error-box')!.classList.contains('hidden')).toBe(false);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});

describe('Consent readiness blocker, 1-click window-title fill, agenda countdown, and copy-notice hardening (#9717)', () => {
  it('computes single deterministic consentStartBlocker in form validation order', () => {
    expect(
      consentStartBlocker({
        title: '   ',
        consentMethod: 'in_call_chat',
        consentAgreed: true,
      }),
    ).toMatchObject({ kind: 'title' });

    expect(
      consentStartBlocker({
        title: 'Họp tuần',
        joinUrl: 'http://meet.google.com/abc',
        consentMethod: 'in_call_chat',
        consentAgreed: true,
      }),
    ).toMatchObject({ kind: 'joinUrl' });

    expect(
      consentStartBlocker({
        title: 'Họp tuần',
        joinUrl: 'https://meet.google.com/abc',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        strictConsentPolicy: true,
      }),
    ).toMatchObject({ kind: 'consentMethod' });

    expect(
      consentStartBlocker({
        title: 'Họp tuần',
        consentMethod: 'unknown',
        consentAgreed: true,
        strictConsentPolicy: true,
      }),
    ).toMatchObject({ kind: 'consentMethod' });

    expect(
      consentStartBlocker({
        title: 'Họp tuần',
        consentMethod: 'in_call_chat',
        consentAgreed: false,
        strictConsentPolicy: true,
      }),
    ).toMatchObject({ kind: 'consentAgreed' });

    // Standard org policy (default, #9907): the hidden method picker and checkbox never block a 1-click start.
    expect(
      consentStartBlocker({
        title: 'Họp tuần',
        consentMethod: '',
        consentAgreed: false,
      }),
    ).toBeNull();
    expect(
      consentStartBlocker({
        title: 'Họp tuần',
        consentMethod: 'told_at_start',
        consentAgreed: false,
        strictConsentPolicy: false,
      }),
    ).toBeNull();

    expect(
      consentStartBlocker({
        title: 'Họp tuần',
        consentMethod: 'in_call_chat',
        consentAgreed: true,
        systemFallbackRequired: true,
        fallbackConfirmed: false,
        isMicOnly: false,
      }),
    ).toMatchObject({ kind: 'systemFallback' });

    // Confirming system fallback OR switching to mic-only clears the fallback blocker.
    expect(
      consentStartBlocker({
        title: 'Họp tuần',
        consentMethod: 'in_call_chat',
        consentAgreed: true,
        systemFallbackRequired: true,
        fallbackConfirmed: true,
        isMicOnly: false,
      }),
    ).toBeNull();
    expect(
      consentStartBlocker({
        title: 'Họp tuần',
        consentMethod: 'in_call_chat',
        consentAgreed: true,
        systemFallbackRequired: true,
        fallbackConfirmed: false,
        isMicOnly: true,
      }),
    ).toBeNull();
    expect(
      consentStartBlocker({
        title: 'Họp tuần',
        joinUrl: '',
        consentMethod: 'told_at_start',
        consentAgreed: true,
      }),
    ).toBeNull();
  });

  it('cleans detected meeting window titles and ignores generic app-only names', () => {
    expect(cleanOfferedWindowTitle(null)).toBeNull();
    expect(cleanOfferedWindowTitle({ appName: 'Zoom', title: 'Zoom' })).toBeNull();
    expect(cleanOfferedWindowTitle({ appName: 'Zoom', title: 'Zoom Workplace' })).toBeNull();
    expect(cleanOfferedWindowTitle({ appName: 'Zoom', title: 'Zoom Meeting' })).toBeNull();
    expect(cleanOfferedWindowTitle({ appName: 'Microsoft Teams', title: 'Microsoft Teams' })).toBeNull();
    expect(cleanOfferedWindowTitle({ appName: 'Zalo PC', title: 'Zalo PC' })).toBeNull();
    expect(cleanOfferedWindowTitle({ appName: 'Slack', title: '   ' })).toBeNull();

    expect(cleanOfferedWindowTitle({ appName: 'Zoom', title: '  Họp giao ban tuần - Zoom Workplace ' })).toBe('Họp giao ban tuần');
    expect(cleanOfferedWindowTitle({ appName: 'Microsoft Teams', title: 'Sprint Review | Microsoft Teams' })).toBe('Sprint Review');
    expect(cleanOfferedWindowTitle({ appName: 'Microsoft Teams', title: 'Sprint Review \u2013 Microsoft Teams' })).toBe('Sprint Review');
    expect(cleanOfferedWindowTitle({ appName: 'Zalo PC', title: 'Zalo - Chốt đơn tuần 48' })).toBe('Chốt đơn tuần 48');
    expect(cleanOfferedWindowTitle({ appName: 'Slack', title: 'Standup' })).toBe('Standup');
    expect(cleanOfferedWindowTitle({ appName: 'Slack', title: 'A'.repeat(250) })).toHaveLength(200);
  });

  it('formats Consent upcoming agenda countdown labels deterministically across boundaries', () => {
    const startIso = '2026-12-18T10:00:00.000Z';
    const endIso = '2026-12-18T10:30:00.000Z';
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);

    expect(formatConsentAgendaCountdown('', endIso, startMs - 60_000)).toBeNull();
    expect(formatConsentAgendaCountdown('bad-date', endIso, startMs - 60_000)).toBeNull();
    expect(formatConsentAgendaCountdown(startIso, endIso, Number.NaN)).toBeNull();

    expect(formatConsentAgendaCountdown(startIso, endIso, startMs - 15 * 60_000)).toEqual({
      kind: 'upcoming',
      label: 'Còn 15 phút',
    });
    expect(formatConsentAgendaCountdown(startIso, endIso, startMs - 60 * 60_000)).toEqual({
      kind: 'upcoming',
      label: 'Còn 1 giờ',
    });
    expect(formatConsentAgendaCountdown(startIso, endIso, startMs - 90 * 60_000)).toEqual({
      kind: 'upcoming',
      label: 'Còn 1 giờ 30 phút',
    });
    expect(formatConsentAgendaCountdown(startIso, endIso, startMs - 3 * 60_000)).toEqual({
      kind: 'imminent',
      label: 'Còn 3 phút',
    });
    expect(formatConsentAgendaCountdown(startIso, endIso, startMs - 20_000)).toEqual({
      kind: 'imminent',
      label: 'Sắp bắt đầu',
    });
    expect(formatConsentAgendaCountdown(startIso, endIso, startMs)).toEqual({
      kind: 'in-progress',
      label: 'Đang diễn ra',
    });
    expect(formatConsentAgendaCountdown(startIso, endIso, endMs)).toBeNull();
    expect(formatConsentAgendaCountdown(startIso, '', startMs + 10_000)).toBeNull();
  });

  it('wires readiness hint via aria-describedby, 1-click window-title fill, agenda countdowns, and hardened copy-notice in Consent DOM', async () => {
    vi.useFakeTimers();
    const fixedNowMs = Date.parse('2026-12-18T10:05:00.000Z');
    vi.setSystemTime(fixedNowMs);

    interface FakeOpt {
      value: string;
      textContent: string;
      hidden?: boolean;
      disabled?: boolean;
      dataset: Record<string, string>;
      remove?: () => void;
    }
    type Listener = (ev: { preventDefault(): void; key?: string }) => void;
    const makeEl = () => {
      const listeners = new Map<string, Listener[]>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      const children: FakeOpt[] = [];
      let curValue = '';
      let focused = false;
      return {
        textContent: '',
        checked: false,
        disabled: false,
        dataset: {} as Record<string, string>,
        focused: () => focused,
        resetFocus: () => {
          focused = false;
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        removeAttribute: (k: string) => attrs.delete(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        set innerHTML(_v: string) {
          children.length = 0;
          curValue = '';
        },
        appendChild(opt: FakeOpt) {
          children.push(opt);
        },
        insertBefore(opt: FakeOpt) {
          children.unshift(opt);
        },
        get firstChild() {
          return children[0] ?? null;
        },
        get options() {
          return children;
        },
        get selectedOptions() {
          return children.filter((c) => c.value === curValue);
        },
        get value() {
          return curValue;
        },
        set value(v: string) {
          curValue = v;
        },
        focus() {
          focused = true;
        },
        addEventListener(type: string, cb: Listener) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string) {
          for (const cb of listeners.get(type) ?? []) cb({ preventDefault() {} });
        },
        dispatchEvent(ev: Event) {
          for (const cb of listeners.get(ev.type) ?? []) cb({ preventDefault: () => ev.preventDefault() });
          return true;
        },
      };
    };

    const byId = new Map<string, ReturnType<typeof makeEl>>();
    for (const id of [
      'heading',
      'consent-form',
      'window-select',
      'agenda-wrap',
      'agenda-select',
      'suggest-box',
      'suggest-title',
      'suggest-detail',
      'suggest-yes',
      'suggest-no',
      'agenda-hint',
      'title-input',
      'window-title-fill-wrap',
      'window-title-fill',
      'window-title-preview',
      'join-url-input',
      'consent-method',
      'notice-text',
      'lang-toggle',
      'copy-notice',
      'copy-status',
      'consent-agreed',
      'consent-strict-wrap',
      'live-notes',
      'fallback-box',
      'fallback-text',
      'fallback-confirm',
      'error-box',
      'start-readiness-hint',
      'refresh-btn',
      'cancel-btn',
      'submit-btn',
    ]) {
      byId.set(id, makeEl());
    }

    const consentSelect = byId.get('consent-method')!;
    consentSelect.appendChild({ value: 'told_at_start', textContent: 'told_at_start', dataset: {} });
    consentSelect.appendChild({ value: 'in_call_chat', textContent: 'in_call_chat', dataset: {} });
    consentSelect.value = 'told_at_start';

    let pushState: (s: ConsentViewState) => void = () => {};
    let copyShouldFail = false;
    const startDrafts: Record<string, unknown>[] = [];

    const initialState: ConsentViewState = {
      busy: false,
      error: null,
      systemFallbackRequired: false,
      windows: [
        { hwnd: '1', pid: 101, client: 'zoom', appName: 'Zoom', title: 'Họp chốt kế hoạch quý 1 - Zoom Workplace' },
        { hwnd: '2', pid: 202, client: 'zoom', appName: 'Zoom', title: 'Zoom' },
      ],
      agendaEnabled: true,
      agendaEvents: [
        {
          id: 'ev-live',
          title: 'Họp giao ban sáng',
          startsAt: '2026-12-18T10:00:00.000Z',
          endsAt: '2026-12-18T10:30:00.000Z',
          joinHost: 'meet.google.com',
        },
        {
          id: 'ev-soon',
          title: 'Trao đổi khách hàng',
          startsAt: '2026-12-18T10:05:30.000Z',
          endsAt: '2026-12-18T10:35:00.000Z',
          joinHost: null,
        },
        {
          id: 'ev-later',
          title: 'Rà soát ngân sách',
          startsAt: '2026-12-18T10:17:00.000Z',
          endsAt: '2026-12-18T10:47:00.000Z',
          joinHost: null,
        },
      ],
      suggestedEventId: 'ev-live',
      noticeVersion: RECORDING_NOTICE.version,
      noticeText: RECORDING_NOTICE.text,
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = {
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: () => ({ value: '', textContent: '', dataset: {} }),
      };
      g.window = {
        ludyDesktopBridge: {
          consentInit: async () => initialState,
          consentRefreshWindows: async () => [...initialState.windows],
          consentRefreshAgenda: async () => ({ events: [...initialState.agendaEvents], suggestedId: 'ev-live' }),
          consentCopyNotice: async () => {
            if (copyShouldFail) throw new Error('clipboard denied');
          },
          consentStart: async (draft: Record<string, unknown>) => {
            startDrafts.push(draft);
            return { ok: true };
          },
          consentCancel: async () => undefined,
          onConsentState: (cb: (s: ConsentViewState) => void) => {
            pushState = cb;
            return () => undefined;
          },
        },
        addEventListener: () => undefined,
      };

      bootConsentUi();
      await vi.advanceTimersByTimeAsync(10);

      const submitBtn = byId.get('submit-btn')!;
      const readinessHint = byId.get('start-readiness-hint')!;
      const fillWrap = byId.get('window-title-fill-wrap')!;
      const fillBtn = byId.get('window-title-fill')!;
      const fillPreview = byId.get('window-title-preview')!;
      const titleInput = byId.get('title-input')!;
      const copyStatus = byId.get('copy-status')!;

      // 1. Agenda countdown labels appear on both suggestion detail and dropdown options without mutating dataset.title.
      expect(byId.get('suggest-detail')!.textContent).toContain('meet.google.com');
      expect(byId.get('suggest-detail')!.textContent).toContain('Đang diễn ra');
      const agendaOpts = byId.get('agenda-select')!.options;
      expect(agendaOpts[1]?.textContent).toContain('(Đang diễn ra)');
      expect(agendaOpts[1]?.dataset.title).toBe('Họp giao ban sáng');
      expect(agendaOpts[2]?.textContent).toContain('(Sắp bắt đầu)');
      expect(agendaOpts[3]?.textContent).toContain('(Còn 12 phút)');

      // 2. Initially blocked on missing title, linked via aria-describedby to #submit-btn.
      expect(submitBtn.disabled).toBe(true);
      expect(submitBtn.getAttribute('aria-describedby')).toBe('start-readiness-hint');
      expect(readinessHint.classList.contains('hidden')).toBe(false);
      expect(readinessHint.dataset.blocker).toBe('title');

      // 3. 1-click "Dùng tên cửa sổ họp" chip is visible for pid:101, fills title, focuses input, clears the last blocker (standard org: no consent tick, #9907), and hides chip.
      expect(fillWrap.classList.contains('hidden')).toBe(false);
      expect(fillBtn.textContent).toBe('Dùng tên cửa sổ họp');
      expect(fillPreview.textContent).toBe('Họp chốt kế hoạch quý 1');
      titleInput.resetFocus();
      fillBtn.dispatch('click');
      expect(titleInput.value).toBe('Họp chốt kế hoạch quý 1');
      expect(titleInput.focused()).toBe(true);
      expect(fillWrap.classList.contains('hidden')).toBe(true);
      expect(readinessHint.dataset.blocker).toBeUndefined();
      expect(submitBtn.disabled).toBe(false);

      // Switching to generic window (pid:202 "Zoom") or mic-only keeps fill chip hidden even if title differs.
      titleInput.value = 'Tên khác';
      titleInput.dispatch('input');
      expect(fillWrap.classList.contains('hidden')).toBe(false);
      byId.get('window-select')!.value = 'pid:202';
      byId.get('window-select')!.dispatch('change');
      expect(fillWrap.classList.contains('hidden')).toBe(true);
      byId.get('window-select')!.value = 'mic-only';
      byId.get('window-select')!.dispatch('change');
      expect(fillWrap.classList.contains('hidden')).toBe(true);

      // 4. The hidden consent checkbox changes nothing under the standard policy: #submit-btn stays enabled.
      byId.get('consent-agreed')!.checked = true;
      byId.get('consent-agreed')!.dispatch('change');
      expect(submitBtn.disabled).toBe(false);
      expect(submitBtn.getAttribute('aria-describedby')).toBeNull();
      expect(readinessHint.classList.contains('hidden')).toBe(true);
      expect(readinessHint.textContent).toBe('');

      // System fallback required blocks non-mic window until confirmed.
      byId.get('window-select')!.value = 'pid:101';
      byId.get('window-select')!.dispatch('change');
      pushState({ ...initialState, systemFallbackRequired: true });
      expect(submitBtn.disabled).toBe(true);
      expect(readinessHint.dataset.blocker).toBe('systemFallback');
      byId.get('fallback-confirm')!.checked = true;
      byId.get('fallback-confirm')!.dispatch('change');
      expect(submitBtn.disabled).toBe(false);
      expect(readinessHint.classList.contains('hidden')).toBe(true);

      // Busy state disables #submit-btn without showing a stale readiness blocker.
      pushState({ ...initialState, busy: true });
      expect(submitBtn.disabled).toBe(true);
      expect(submitBtn.textContent).toBe('Đang chuẩn bị...');
      expect(readinessHint.classList.contains('hidden')).toBe(true);
      expect(submitBtn.getAttribute('aria-describedby')).toBeNull();

      // 5. Copy-notice success nudges in_call_chat without auto-mutating consentMethod or consentAgreed; rejection shows error feedback cleanly.
      pushState({ ...initialState, busy: false });
      consentSelect.value = 'told_at_start';
      byId.get('copy-notice')!.dispatch('click');
      await vi.advanceTimersByTimeAsync(10);
      expect(copyStatus.classList.contains('is-error')).toBe(false);
      expect(copyStatus.textContent).toContain('Đã dán thông báo vào khung chat cuộc họp');
      expect(consentSelect.value).toBe('told_at_start');

      consentSelect.value = 'in_call_chat';
      byId.get('copy-notice')!.dispatch('click');
      await vi.advanceTimersByTimeAsync(10);
      expect(copyStatus.textContent).toBe('Đã sao chép thông báo vào bộ nhớ tạm.');

      copyShouldFail = true;
      byId.get('copy-notice')!.dispatch('click');
      await vi.advanceTimersByTimeAsync(10);
      expect(copyStatus.classList.contains('is-error')).toBe(true);
      expect(copyStatus.textContent).toContain('Không sao chép được thông báo');
      byId.get('lang-toggle')!.dispatch('click');
      expect(copyStatus.classList.contains('is-error')).toBe(false);
      expect(copyStatus.textContent).toBe('');

      // 6. Standard org (default, #9907): the written-consent block stays hidden, #live-notes stays, and a 1-click
      // start sends told_at_start + consentAgreed true whatever the hidden controls hold.
      const strictWrap = byId.get('consent-strict-wrap')!;
      const consentAgreedEl = byId.get('consent-agreed')!;
      expect(strictWrap.classList.contains('hidden')).toBe(true);
      expect(byId.get('live-notes')!.classList.contains('hidden')).toBe(false);
      consentSelect.value = 'in_call_chat';
      consentAgreedEl.checked = false;
      consentAgreedEl.dispatch('change');
      expect(submitBtn.disabled).toBe(false);
      byId.get('consent-form')!.dispatch('submit');
      await vi.advanceTimersByTimeAsync(10);
      expect(startDrafts).toHaveLength(1);
      expect(startDrafts[0]).toMatchObject({ consentMethod: 'told_at_start', consentAgreed: true });

      // Strict org (after the server's fail-closed 422): the block is revealed, focus moves to the picker, any earlier
      // tick is cleared, and Start waits for a written method plus an explicit confirmation.
      titleInput.value = 'Họp chốt kế hoạch quý 1';
      titleInput.dispatch('input');
      consentAgreedEl.checked = true;
      consentSelect.resetFocus();
      pushState({ ...initialState, strictConsentPolicy: true, error: 'Tổ chức này chỉ nhận thông báo bằng văn bản' });
      expect(strictWrap.classList.contains('hidden')).toBe(false);
      expect(consentSelect.focused()).toBe(true);
      expect(consentAgreedEl.checked).toBe(false);
      expect(consentSelect.value).toBe('in_call_chat');
      expect(submitBtn.disabled).toBe(true);
      expect(readinessHint.dataset.blocker).toBe('consentAgreed');
      consentAgreedEl.checked = true;
      consentAgreedEl.dispatch('change');
      expect(submitBtn.disabled).toBe(false);
      byId.get('consent-form')!.dispatch('submit');
      await vi.advanceTimersByTimeAsync(10);
      expect(startDrafts).toHaveLength(2);
      expect(startDrafts[1]).toMatchObject({ consentMethod: 'in_call_chat', consentAgreed: true });

      // Org switch or sign-out drops the strict flag: the block hides again and 1-click start is back.
      // Previous successful submit cleared titleInput via resetPickers(), so entering a fresh title enables 1-click start immediately.
      expect(titleInput.value).toBe('');
      pushState({ ...initialState, strictConsentPolicy: false });
      expect(strictWrap.classList.contains('hidden')).toBe(true);
      titleInput.value = 'Cuộc họp mới';
      titleInput.dispatch('input');
      expect(submitBtn.disabled).toBe(false);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
      vi.useRealTimers();
    }
  });

  it('keeps consent-ui standalone with zero runtime imports, zero direct clipboard calls, and zero em dashes (#9717)', () => {
    const consentUiSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/consent-ui.ts', import.meta.url)), 'utf8');
    const consentHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/consent.html', import.meta.url)), 'utf8');
    const stripped = stripTypeScriptTypes(consentUiSrc, { mode: 'strip' });

    expect(stripped).not.toMatch(/\bimport\s+[^'"]*['"]\.\.?\//);
    expect(consentUiSrc).not.toContain('navigator.clipboard');
    expect(consentUiSrc).not.toContain('\u2014');
    expect(consentHtml).not.toContain('\u2014');
    expect(consentHtml).not.toMatch(/\sstyle=/);
    expect(consentHtml).toContain('id="start-readiness-hint"');
    expect(consentHtml).toContain('role="status"');
    expect(consentHtml).toContain('aria-live="polite"');
    expect(consentHtml).toContain('id="window-title-fill"');
    expect(consentHtml).toContain('<details class="template-disclosure">');
    expect(consentHtml).not.toContain('<details class="template-disclosure" open>');
    expect(consentHtml).toContain('id="consent-options-summary"');
    // #9907: the written-consent block ships hidden (standard policy, 1-click start) and #live-notes sits outside it.
    expect(consentHtml).toContain('id="consent-strict-wrap" class="consent-strict-wrap hidden"');
    const strictWrapAt = consentHtml.indexOf('id="consent-strict-wrap"');
    expect(strictWrapAt).toBeLessThan(consentHtml.indexOf('id="consent-method"'));
    expect(consentHtml.indexOf('id="consent-agreed"')).toBeLessThan(consentHtml.indexOf('id="live-notes"'));
    const afterAgreed = consentHtml.slice(consentHtml.indexOf('id="consent-agreed"'), consentHtml.indexOf('for="live-notes"'));
    expect(afterAgreed).toMatch(/<\/label>\s*<\/div>\s*<label class="check-row" $/);
    expect(consentHtml.indexOf('class="disclosure-content"')).toBeLessThan(consentHtml.indexOf('id="link-targets-wrap"'));
    const css = readFileSync(fileURLToPath(new URL('../src/capture/ui/styles.css', import.meta.url)), 'utf8');
    expect(css).toContain('.options-disclosure-summary');
    expect(css).toContain('.options-summary');
  });

  it('formats and live-updates the collapsed Consent options summary across template, language, visibility, and link pickers (#9839)', async () => {
    expect(
      formatConsentOptionsSummary({
        summaryTemplate: 'general',
        language: 'vi',
        visibility: 'attendees',
      }),
    ).toBe('Tóm tắt chung · Tiếng Việt · Người dự họp');

    expect(
      formatConsentOptionsSummary({
        summaryTemplate: 'customer',
        language: 'en',
        visibility: 'org',
        projectName: '  Dự án   Alpha  ',
        partyName: 'Công ty Beta',
      }),
    ).toBe('Họp khách hàng · English · Toàn công ty · Dự án Alpha · Công ty Beta');

    expect(
      formatConsentOptionsSummary({
        summaryTemplate: 'unknown',
        language: 'fr',
        visibility: 'invalid',
        projectName: '   ',
        partyName: null,
      }),
    ).toBe('Tóm tắt chung · Tiếng Việt · Người dự họp');

    interface FakeOption {
      value: string;
      textContent: string;
      dataset: Record<string, string>;
    }
    type Listener = (ev: { preventDefault(): void; key?: string }) => void;
    const makeEl = () => {
      const listeners = new Map<string, Listener[]>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      const children: FakeOption[] = [];
      let curValue = '';
      return {
        value: '',
        textContent: '',
        checked: false,
        disabled: false,
        dataset: {} as Record<string, string>,
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        removeAttribute: (k: string) => attrs.delete(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        set innerHTML(_v: string) {
          children.length = 0;
        },
        appendChild(opt: FakeOption) {
          children.push(opt);
        },
        get options() {
          return children;
        },
        get selectedOptions() {
          return children.filter((c) => c.value === curValue);
        },
        get selectedIndexValue() {
          return curValue;
        },
        set selectValue(v: string) {
          curValue = v;
        },
        focus() {},
        addEventListener(type: string, cb: Listener) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string) {
          for (const cb of listeners.get(type) ?? []) cb({ preventDefault() {} });
        },
      };
    };

    const byId = new Map<string, ReturnType<typeof makeEl>>();
    for (const id of [
      'heading',
      'consent-form',
      'window-select',
      'agenda-wrap',
      'agenda-select',
      'suggest-box',
      'suggest-title',
      'suggest-detail',
      'suggest-yes',
      'suggest-no',
      'agenda-hint',
      'title-input',
      'summary-template-select',
      'consent-options-summary',
      'meeting-lang-vi',
      'meeting-lang-en',
      'meeting-vis-attendees',
      'meeting-vis-org',
      'link-targets-wrap',
      'project-wrap',
      'project-select',
      'party-wrap',
      'party-select',
      'join-url-input',
      'consent-method',
      'notice-text',
      'lang-toggle',
      'copy-notice',
      'copy-status',
      'consent-agreed',
      'live-notes',
      'fallback-box',
      'fallback-text',
      'fallback-confirm',
      'error-box',
      'refresh-btn',
      'cancel-btn',
      'submit-btn',
    ]) {
      byId.set(id, makeEl());
    }
    for (const selectId of ['window-select', 'agenda-select', 'project-select', 'party-select']) {
      const sel = byId.get(selectId)!;
      Object.defineProperty(sel, 'value', {
        get: () => sel.selectedIndexValue,
        set: (v: string) => {
          sel.selectValue = v;
        },
      });
    }
    byId.get('summary-template-select')!.value = 'general';
    byId.get('meeting-lang-vi')!.checked = true;
    byId.get('meeting-vis-attendees')!.checked = true;

    let pushState: (state: ConsentViewState) => void = () => {};
    const baseState: ConsentViewState = {
      busy: false,
      error: null,
      systemFallbackRequired: false,
      windows: [],
      agendaEnabled: false,
      agendaEvents: [],
      summaryTemplate: 'briefing',
      linkTargets: {
        projects: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Website 2026' }],
        parties: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Khách hàng Minh An' }],
      },
      noticeVersion: RECORDING_NOTICE.version,
      noticeText: RECORDING_NOTICE.text,
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = {
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: () => ({ value: '', textContent: '', dataset: {} }),
      };
      g.window = {
        ludyDesktopBridge: {
          consentInit: async () => baseState,
          consentRefreshWindows: async () => [],
          consentRefreshAgenda: async () => ({ events: [], suggestedId: null }),
          consentCopyNotice: async () => undefined,
          consentStart: async () => ({ ok: true }),
          consentCancel: async () => undefined,
          onConsentState: (cb: (state: ConsentViewState) => void) => {
            pushState = cb;
            return () => undefined;
          },
        },
        addEventListener: () => undefined,
      };

      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const summaryEl = byId.get('consent-options-summary')!;
      expect(summaryEl.textContent).toBe('Họp giao ban · Tiếng Việt · Người dự họp');
      expect(summaryEl.getAttribute('title')).toBe('Họp giao ban · Tiếng Việt · Người dự họp');

      // Change template, language, visibility, project, and customer pickers -> summary updates live.
      byId.get('summary-template-select')!.value = 'one_on_one';
      byId.get('summary-template-select')!.dispatch('change');
      expect(summaryEl.textContent).toBe('Họp 1:1 · Tiếng Việt · Người dự họp');

      byId.get('meeting-lang-vi')!.checked = false;
      byId.get('meeting-lang-en')!.checked = true;
      byId.get('meeting-lang-en')!.dispatch('change');
      expect(summaryEl.textContent).toBe('Họp 1:1 · English · Người dự họp');

      byId.get('meeting-vis-attendees')!.checked = false;
      byId.get('meeting-vis-org')!.checked = true;
      byId.get('meeting-vis-org')!.dispatch('change');
      expect(summaryEl.textContent).toBe('Họp 1:1 · English · Toàn công ty');

      byId.get('project-select')!.value = '11111111-1111-4111-8111-111111111111';
      byId.get('project-select')!.dispatch('change');
      byId.get('party-select')!.value = '22222222-2222-4222-8222-222222222222';
      byId.get('party-select')!.dispatch('change');
      expect(summaryEl.textContent).toBe('Họp 1:1 · English · Toàn công ty · Website 2026 · Khách hàng Minh An');
      expect(summaryEl.getAttribute('title')).toBe('Họp 1:1 · English · Toàn công ty · Website 2026 · Khách hàng Minh An');

      // clearLinkSelection drops project/party from collapsed summary immediately.
      pushState({ ...baseState, clearLinkSelection: true });
      expect(summaryEl.textContent).toBe('Họp 1:1 · English · Toàn công ty');

      // Cancel resets language/visibility pickers and clears summaryTemplateUserChanged so re-open restores server template.
      byId.get('cancel-btn')!.dispatch('click');
      expect(summaryEl.textContent).toBe('Họp 1:1 · Tiếng Việt · Người dự họp');
      pushState(baseState);
      expect(summaryEl.textContent).toBe('Họp giao ban · Tiếng Việt · Người dự họp');
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});

describe('Consent hardening: submit races, IME Escape, refresh isolation, and startup/error visibility (#10007)', () => {
  interface HardeningOption {
    value: string;
    textContent: string;
    hidden?: boolean;
    disabled?: boolean;
    dataset: Record<string, string>;
    remove?: () => void;
  }
  interface HardeningEvent {
    preventDefault(): void;
    key?: string;
    isComposing?: boolean;
    keyCode?: number;
  }
  type HardeningListener = (ev: HardeningEvent) => void;

  function makeHardeningHarness(options?: {
    consentInit?: () => Promise<ConsentViewState>;
    consentRefreshWindows?: () => Promise<ConsentViewState['windows']>;
    consentRefreshAgenda?: () => Promise<{ events: ConsentViewState['agendaEvents']; suggestedId: string | null }>;
    consentRefreshLinkTargets?: () => Promise<NonNullable<ConsentViewState['linkTargets']>>;
    consentCopyNotice?: (language: 'vi' | 'en') => Promise<void>;
    consentStart?: (
      draft: Record<string, unknown>,
    ) => Promise<{ ok: boolean; error?: string; systemFallbackRequired?: boolean; macAudioSettingsAvailable?: boolean }>;
    consentCancel?: () => Promise<void>;
    openMacAudioSettings?: () => Promise<void>;
  }) {
    const makeEl = () => {
      const listeners = new Map<string, HardeningListener[]>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      const children: HardeningOption[] = [];
      let curValue = '';
      let focused = false;
      return {
        textContent: '',
        checked: false,
        disabled: false,
        dataset: {} as Record<string, string>,
        focused: () => focused,
        resetFocus: () => {
          focused = false;
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        removeAttribute: (k: string) => attrs.delete(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        set innerHTML(_v: string) {
          children.length = 0;
          curValue = '';
        },
        replaceChildren() {
          children.length = 0;
          curValue = '';
        },
        appendChild(opt: HardeningOption) {
          children.push(opt);
        },
        insertBefore(opt: HardeningOption) {
          children.unshift(opt);
        },
        get firstChild() {
          return children[0] ?? null;
        },
        get options() {
          return children;
        },
        get selectedOptions() {
          return children.filter((c) => c.value === curValue);
        },
        get value() {
          return curValue;
        },
        set value(v: string) {
          curValue = v;
        },
        focus() {
          focused = true;
        },
        addEventListener(type: string, cb: HardeningListener) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, extra?: Partial<HardeningEvent>) {
          let prevented = false;
          for (const cb of listeners.get(type) ?? []) {
            cb({
              preventDefault() {
                prevented = true;
              },
              ...extra,
            });
          }
          return prevented;
        },
      };
    };

    const byId = new Map<string, ReturnType<typeof makeEl>>();
    for (const id of [
      'heading',
      'consent-form',
      'window-select',
      'agenda-wrap',
      'agenda-select',
      'suggest-box',
      'suggest-title',
      'suggest-detail',
      'suggest-yes',
      'suggest-no',
      'agenda-hint',
      'title-input',
      'quick-title',
      'window-title-fill-wrap',
      'window-title-fill',
      'window-title-preview',
      'summary-template-select',
      'consent-options-summary',
      'meeting-lang-vi',
      'meeting-lang-en',
      'meeting-vis-attendees',
      'meeting-vis-org',
      'link-targets-wrap',
      'project-wrap',
      'project-select',
      'party-wrap',
      'party-select',
      'join-url-input',
      'consent-method',
      'notice-text',
      'lang-toggle',
      'copy-notice',
      'copy-status',
      'consent-agreed',
      'consent-strict-wrap',
      'live-notes',
      'fallback-box',
      'fallback-text',
      'fallback-confirm',
      'error-box',
      'mac-settings-btn',
      'start-readiness-hint',
      'refresh-btn',
      'cancel-btn',
      'submit-btn',
    ]) {
      byId.set(id, makeEl());
    }
    byId.get('summary-template-select')!.value = 'general';
    byId.get('meeting-lang-vi')!.checked = true;
    byId.get('meeting-vis-attendees')!.checked = true;
    const consentMethodEl = byId.get('consent-method')!;
    consentMethodEl.appendChild({ value: 'told_at_start', textContent: 'told_at_start', dataset: {} });
    consentMethodEl.appendChild({ value: 'in_call_chat', textContent: 'in_call_chat', dataset: {} });
    consentMethodEl.value = 'told_at_start';

    const winListeners = new Map<string, HardeningListener[]>();
    let pushState: (s: ConsentViewState) => void = () => {};

    const defaultState: ConsentViewState = {
      busy: false,
      error: null,
      systemFallbackRequired: false,
      windows: [{ hwnd: '1', pid: 101, client: 'zoom', appName: 'Zoom', title: 'Họp sản phẩm - Zoom' }],
      agendaEnabled: true,
      agendaEvents: [
        {
          id: 'ev-1',
          title: 'Họp giao ban đầu tuần',
          startsAt: '2026-12-18T10:00:00.000Z',
          endsAt: '2026-12-18T10:30:00.000Z',
          joinHost: 'meet.google.com',
        },
      ],
      suggestedEventId: 'ev-1',
      linkTargets: {
        projects: [{ id: 'proj-1', name: 'Dự án Alpha' }],
        parties: [{ id: 'party-1', name: 'Khách hàng Beta' }],
      },
      noticeVersion: RECORDING_NOTICE.version,
      noticeText: RECORDING_NOTICE.text,
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    g.document = {
      documentElement: { lang: 'vi' },
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: () => ({ value: '', textContent: '', dataset: {} }),
    };
    g.window = {
      ludyDesktopBridge: {
        consentInit: options?.consentInit ?? (async () => defaultState),
        consentRefreshWindows: options?.consentRefreshWindows ?? (async () => [...defaultState.windows]),
        consentRefreshAgenda:
          options?.consentRefreshAgenda ??
          (async () => ({ events: [...defaultState.agendaEvents], suggestedId: defaultState.suggestedEventId ?? null })),
        ...(options?.consentRefreshLinkTargets ? { consentRefreshLinkTargets: options.consentRefreshLinkTargets } : {}),
        consentCopyNotice: options?.consentCopyNotice ?? (async () => undefined),
        consentStart: options?.consentStart ?? (async () => ({ ok: true })),
        consentCancel: options?.consentCancel ?? (async () => undefined),
        ...(options?.openMacAudioSettings ? { openMacAudioSettings: options.openMacAudioSettings } : {}),
        onConsentState: (cb: (s: ConsentViewState) => void) => {
          pushState = cb;
          return () => undefined;
        },
      },
      addEventListener: (type: string, cb: HardeningListener) => {
        const list = winListeners.get(type) ?? [];
        list.push(cb);
        winListeners.set(type, list);
      },
    };

    const dispatchWindowKeydown = (ev: Partial<HardeningEvent>): boolean => {
      let prevented = false;
      for (const cb of winListeners.get('keydown') ?? []) {
        cb({
          preventDefault() {
            prevented = true;
          },
          ...ev,
        });
      }
      return prevented;
    };

    return {
      byId,
      defaultState,
      pushState: (s: ConsentViewState) => pushState(s),
      dispatchWindowKeydown,
      cleanup: () => {
        g.window = prevWindow;
        g.document = prevDocument;
      },
    };
  }

  it('prevents duplicate consentStart submits while pending, locks controls, and enforces systemFallbackRequired parity', async () => {
    let resolveStart: ((res: { ok: boolean; error?: string; systemFallbackRequired?: boolean }) => void) | null = null;
    let startCalls = 0;
    let shouldRejectStart = false;
    const harness = makeHardeningHarness({
      consentStart: () => {
        startCalls += 1;
        if (shouldRejectStart) {
          return Promise.reject(new Error('IPC disconnected'));
        }
        return new Promise((resolve) => {
          resolveStart = resolve;
        });
      },
    });

    try {
      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const { byId, defaultState, pushState } = harness;
      const form = byId.get('consent-form')!;
      const titleInput = byId.get('title-input')!;
      const submitBtn = byId.get('submit-btn')!;
      const cancelBtn = byId.get('cancel-btn')!;
      const fallbackConfirm = byId.get('fallback-confirm')!;
      const errorBox = byId.get('error-box')!;

      // 1. systemFallbackRequired + non-mic window + unchecked fallbackConfirm blocks submit before IPC.
      titleInput.value = 'Họp tuần';
      pushState({ ...defaultState, systemFallbackRequired: true, error: 'Cần bật ghi toàn bộ âm thanh' });
      fallbackConfirm.checked = false;
      fallbackConfirm.resetFocus();
      form.dispatch('submit');
      expect(startCalls).toBe(0);
      expect(fallbackConfirm.getAttribute('aria-invalid')).toBe('true');
      expect(fallbackConfirm.focused()).toBe(true);
      expect(errorBox.classList.contains('hidden')).toBe(false);

      // Checking fallbackConfirm clears aria-invalid and allows submit; rapid double-submit fires IPC once.
      fallbackConfirm.checked = true;
      fallbackConfirm.dispatch('change');
      expect(fallbackConfirm.getAttribute('aria-invalid')).toBeNull();

      form.dispatch('submit');
      form.dispatch('submit');
      expect(startCalls).toBe(1);
      expect(submitBtn.disabled).toBe(true);
      expect(cancelBtn.disabled).toBe(true);
      expect(submitBtn.textContent).toBe('Đang chuẩn bị...');

      // Resolving releases the lock in finally.
      resolveStart!({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(cancelBtn.disabled).toBe(false);

      // 2. Rejecting consentStart also releases lock in finally and shows error.
      shouldRejectStart = true;
      pushState({ ...defaultState, systemFallbackRequired: false });
      titleInput.value = 'Họp thứ hai';
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(startCalls).toBe(2);
      expect(cancelBtn.disabled).toBe(false);
      expect(submitBtn.disabled).toBe(false);
      expect(errorBox.classList.contains('hidden')).toBe(false);

      // 3. Submit while current.busy === true is ignored without IPC.
      pushState({ ...defaultState, busy: true });
      form.dispatch('submit');
      expect(startCalls).toBe(2);
    } finally {
      harness.cleanup();
    }
  });

  it('ignores Escape during Vietnamese IME composition or submitting/busy, and resets all meeting fields on cancel and successful start', async () => {
    let cancelCalls = 0;
    let resolveStart: ((res: { ok: boolean }) => void) | null = null;
    const harness = makeHardeningHarness({
      consentCancel: async () => {
        cancelCalls += 1;
      },
      consentStart: () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    });

    try {
      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const { byId, defaultState, pushState, dispatchWindowKeydown } = harness;
      const titleInput = byId.get('title-input')!;
      const joinUrlInput = byId.get('join-url-input')!;
      const agendaSelect = byId.get('agenda-select')!;
      const projectSelect = byId.get('project-select')!;
      const partySelect = byId.get('party-select')!;
      const suggestBox = byId.get('suggest-box')!;

      // Populate fields and dismiss suggestion + apply preselect.
      pushState({ ...defaultState, preselectedEventId: 'ev-1' });
      expect(titleInput.value).toBe('Họp giao ban đầu tuần');
      expect(agendaSelect.value).toBe('0');
      joinUrlInput.value = 'https://meet.google.com/abc-defg-hij';
      projectSelect.value = 'proj-1';
      partySelect.value = 'party-1';

      // Vietnamese IME composing Escape (isComposing or keyCode 229) must NOT cancel or preventDefault.
      expect(dispatchWindowKeydown({ key: 'Escape', isComposing: true })).toBe(false);
      expect(dispatchWindowKeydown({ key: 'Escape', keyCode: 229 })).toBe(false);
      expect(cancelCalls).toBe(0);
      expect(titleInput.value).toBe('Họp giao ban đầu tuần');

      // Escape while busy must NOT cancel.
      pushState({ ...defaultState, busy: true });
      expect(dispatchWindowKeydown({ key: 'Escape', isComposing: false, keyCode: 27 })).toBe(false);
      expect(cancelCalls).toBe(0);

      // Escape while submitting must NOT cancel.
      pushState({ ...defaultState, busy: false });
      byId.get('consent-form')!.dispatch('submit');
      expect(dispatchWindowKeydown({ key: 'Escape', isComposing: false, keyCode: 27 })).toBe(false);
      expect(cancelCalls).toBe(0);

      // Successful submit resets every input/picker/suggestion state so reused window never leaks.
      resolveStart!({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(titleInput.value).toBe('');
      expect(joinUrlInput.value).toBe('');
      expect(agendaSelect.value).toBe('');
      expect(projectSelect.value).toBe('');
      expect(partySelect.value).toBe('');

      // Re-pushing the same preselectedEventId works again because appliedPreselectId and lastAutoFilledTitle were cleared.
      pushState({ ...defaultState, preselectedEventId: 'ev-1' });
      expect(agendaSelect.value).toBe('0');
      expect(titleInput.value).toBe('Họp giao ban đầu tuần');

      // Re-pushing after cancel with suggestedEventId works again because answeredSuggestions cleared.
      byId.get('cancel-btn')!.dispatch('click');
      expect(cancelCalls).toBe(1);
      pushState({ ...defaultState, preselectedEventId: null, suggestedEventId: 'ev-1' });
      expect(suggestBox.classList.contains('hidden')).toBe(false);
      byId.get('suggest-no')!.dispatch('click');
      expect(suggestBox.classList.contains('hidden')).toBe(true);

      // Fill fields again, then press non-composing Escape -> calls consentCancel and clears all fields & answeredSuggestions.
      titleInput.value = 'Cuộc họp mật';
      joinUrlInput.value = 'https://zoom.us/j/123456789';
      projectSelect.value = 'proj-1';
      partySelect.value = 'party-1';
      agendaSelect.value = '0';

      expect(dispatchWindowKeydown({ key: 'Escape', isComposing: false, keyCode: 27 })).toBe(true);
      expect(cancelCalls).toBe(2);
      expect(titleInput.value).toBe('');
      expect(joinUrlInput.value).toBe('');
      expect(agendaSelect.value).toBe('');
      expect(projectSelect.value).toBe('');
      expect(partySelect.value).toBe('');

      // Reopening with the previously dismissed suggestion shows it again cleanly.
      pushState({ ...defaultState, preselectedEventId: null, suggestedEventId: 'ev-1' });
      expect(suggestBox.classList.contains('hidden')).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  it('isolates offline agenda/link-target refresh rejections with Promise.allSettled, manages aria-busy, and drops stale slow refreshes', async () => {
    let refreshAttempt = 0;
    let resolveSlowWins: ((wins: ConsentViewState['windows']) => void) | null = null;
    let resolveSlowAgenda: ((res: { events: ConsentViewState['agendaEvents']; suggestedId: string | null }) => void) | null = null;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const harness = makeHardeningHarness({
      consentRefreshWindows: () => {
        refreshAttempt += 1;
        if (refreshAttempt === 1) {
          return Promise.resolve([{ hwnd: '2', pid: 202, client: 'teams', appName: 'Teams', title: 'Họp khách hàng' }]);
        }
        if (refreshAttempt === 2) {
          return new Promise((resolve) => {
            resolveSlowWins = resolve;
          });
        }
        return Promise.resolve([{ hwnd: '3', pid: 303, client: 'slack', appName: 'Slack', title: 'Huddle mới nhất' }]);
      },
      consentRefreshAgenda: () => {
        if (refreshAttempt === 1) {
          return Promise.reject(new Error('offline agenda'));
        }
        if (refreshAttempt === 2) {
          return new Promise((resolve) => {
            resolveSlowAgenda = resolve;
          });
        }
        return Promise.resolve({
          events: [
            {
              id: 'ev-new',
              title: 'Lịch mới nhất',
              startsAt: '2026-12-18T11:00:00.000Z',
              endsAt: '2026-12-18T11:30:00.000Z',
              joinHost: null,
            },
          ],
          suggestedId: 'ev-new',
        });
      },
      consentRefreshLinkTargets: () => {
        if (refreshAttempt === 1) {
          return Promise.reject(new Error('offline link targets'));
        }
        return Promise.resolve({
          projects: [{ id: 'proj-2', name: 'Dự án Mới' }],
          parties: [],
        });
      },
    });

    try {
      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const { byId } = harness;
      const refreshBtn = byId.get('refresh-btn')!;
      const windowSelect = byId.get('window-select')!;
      const errorBox = byId.get('error-box')!;

      // 1. Agenda & link-targets reject while windows resolve: no unhandled rejection, windows still update, inline notice appears.
      refreshBtn.dispatch('click');
      expect(refreshBtn.disabled).toBe(true);
      expect(refreshBtn.getAttribute('aria-busy')).toBe('true');

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
      expect(refreshBtn.disabled).toBe(false);
      expect(refreshBtn.getAttribute('aria-busy')).toBeNull();
      expect(windowSelect.options.map((o) => o.textContent)).toEqual(['Teams: Họp khách hàng', 'Ghi âm trực tiếp (Micro)']);
      expect(errorBox.classList.contains('hidden')).toBe(false);
      expect(errorBox.textContent).toContain('Không thể làm mới toàn bộ danh sách');

      // 2. Re-entrant click while slow refresh (#2) is in-flight is deduplicated; after state push unlocks refresh, fast #3 wins and slow #2 is ignored.
      refreshBtn.dispatch('click'); // attempt 2 (slow)
      expect(refreshBtn.disabled).toBe(true);
      expect(refreshBtn.getAttribute('aria-busy')).toBe('true');

      refreshBtn.dispatch('click'); // blocked by synchronous refreshing lock
      expect(refreshAttempt).toBe(2);
      expect(refreshBtn.disabled).toBe(true);
      expect(refreshBtn.getAttribute('aria-busy')).toBe('true');

      // State push unlocks refreshBtn and invalidates slow attempt #2 so a fresh refresh (#3) can run.
      harness.pushState(harness.defaultState);
      expect(refreshBtn.disabled).toBe(false);
      refreshBtn.dispatch('click'); // attempt 3 (fast)
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(refreshAttempt).toBe(3);
      expect(refreshBtn.disabled).toBe(false);
      expect(refreshBtn.getAttribute('aria-busy')).toBeNull();
      expect(windowSelect.options.map((o) => o.textContent)).toEqual(['Slack: Huddle mới nhất', 'Ghi âm trực tiếp (Micro)']);
      expect(errorBox.classList.contains('hidden')).toBe(true);

      // Slow refresh #2 finally resolves with stale data -> must NOT overwrite #3.
      resolveSlowWins!([{ hwnd: '9', pid: 909, client: 'zoom', appName: 'Zoom', title: 'Stale Zoom' }]);
      resolveSlowAgenda!({ events: [], suggestedId: null });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(windowSelect.options.map((o) => o.textContent)).toEqual(['Slack: Huddle mới nhất', 'Ghi âm trực tiếp (Micro)']);
      expect(byId.get('agenda-select')!.options.map((o) => o.dataset.title)).toContain('Lịch mới nhất');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      harness.cleanup();
    }
  });

  it('preserves onConsentState push arriving before consentInit resolves, catches init rejection, and shows failed consentStart errors even after prior systemFallbackRequired', async () => {
    // Part A: onConsentState arrives before delayed consentInit resolves.
    let resolveInit: ((state: ConsentViewState) => void) | null = null;
    const harnessA = makeHardeningHarness({
      consentInit: () =>
        new Promise((resolve) => {
          resolveInit = resolve;
        }),
      consentStart: async () => ({ ok: false, error: 'NETWORK', systemFallbackRequired: false }),
    });

    try {
      bootConsentUi();
      const { byId, defaultState, pushState } = harnessA;

      // Fresher push arrives first (with systemFallbackRequired: true and newer window list).
      pushState({
        ...defaultState,
        windows: [{ hwnd: '8', pid: 808, client: 'zoom', appName: 'Zoom', title: 'Phiên mới nhất' }],
        systemFallbackRequired: true,
        error: 'Cần bật quyền ghi âm hệ thống',
      });
      expect(byId.get('window-select')!.options[0]?.textContent).toBe('Zoom: Phiên mới nhất');

      // Delayed consentInit resolves with stale state -> must be ignored.
      byId.get('heading')!.resetFocus();
      resolveInit!({
        ...defaultState,
        windows: [{ hwnd: '1', pid: 101, client: 'zoom', appName: 'Zoom', title: 'Phiên cũ' }],
        systemFallbackRequired: false,
        error: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(byId.get('window-select')!.options[0]?.textContent).toBe('Zoom: Phiên mới nhất');
      expect(byId.get('heading')!.focused()).toBe(false);

      // Prior current.systemFallbackRequired is still true; user switches to mic-only and consentStart returns { ok: false, error: 'NETWORK', systemFallbackRequired: false }.
      byId.get('window-select')!.value = 'mic-only';
      byId.get('window-select')!.dispatch('change');
      byId.get('title-input')!.value = 'Họp trực tiếp';
      byId.get('consent-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(byId.get('error-box')!.classList.contains('hidden')).toBe(false);
      expect(byId.get('error-box')!.textContent).toBe('NETWORK');
    } finally {
      harnessA.cleanup();
    }

    // Part B: consentInit rejects -> no unhandled rejection, inline error notice appears, and clicking Refresh recovers.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    let initAttempts = 0;
    const harnessB = makeHardeningHarness({
      consentInit: () => {
        initAttempts += 1;
        if (initAttempts === 1) return Promise.reject(new Error('init failed'));
        return Promise.resolve({
          busy: false,
          error: null,
          systemFallbackRequired: false,
          windows: [{ hwnd: '5', pid: 505, client: 'zoom', appName: 'Zoom', title: 'Phục hồi sau lỗi' }],
          agendaEnabled: false,
          agendaEvents: [],
          noticeVersion: RECORDING_NOTICE.version,
          noticeText: RECORDING_NOTICE.text,
        });
      },
    });
    try {
      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
      expect(harnessB.byId.get('error-box')!.classList.contains('hidden')).toBe(false);
      expect(harnessB.byId.get('error-box')!.textContent).toContain('Không thể tải trạng thái');

      harnessB.byId.get('refresh-btn')!.dispatch('click');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(harnessB.byId.get('error-box')!.classList.contains('hidden')).toBe(true);
      expect(harnessB.byId.get('window-select')!.options[0]?.textContent).toBe('Zoom: Phục hồi sau lỗi');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      harnessB.cleanup();
    }
  });

  it('guards openMacAudioSettings and consentCopyNotice against rejections, sync throws, in-flight duplicates, and stale copy callbacks (#10164)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    let macSettingsCalls = 0;
    let macMode: 'pending-reject' | 'sync-throw' | 'resolve' = 'pending-reject';
    let rejectMacSettings: ((err: Error) => void) | null = null;

    let copyCalls = 0;
    let copyMode: 'pending' | 'sync-throw' | 'resolve' = 'pending';
    const pendingCopies: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

    const harness = makeHardeningHarness({
      openMacAudioSettings: () => {
        macSettingsCalls += 1;
        if (macMode === 'sync-throw') {
          throw new Error('sync open settings failure');
        }
        if (macMode === 'resolve') {
          return Promise.resolve();
        }
        return new Promise<void>((_resolve, reject) => {
          rejectMacSettings = reject;
        });
      },
      consentCopyNotice: () => {
        copyCalls += 1;
        if (copyMode === 'sync-throw') {
          throw new Error('sync clipboard failure');
        }
        if (copyMode === 'resolve') {
          return Promise.resolve();
        }
        return new Promise<void>((resolve, reject) => {
          pendingCopies.push({ resolve, reject });
        });
      },
    });

    try {
      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const { byId, defaultState, pushState } = harness;
      const macBtn = byId.get('mac-settings-btn')!;
      const errorBox = byId.get('error-box')!;
      const copyBtn = byId.get('copy-notice')!;
      const copyStatus = byId.get('copy-status')!;
      const langToggle = byId.get('lang-toggle')!;
      const cancelBtn = byId.get('cancel-btn')!;

      pushState({ ...defaultState, macAudioSettingsAvailable: true });
      expect(macBtn.classList.contains('hidden')).toBe(false);

      // 1. In-flight guard deduplicates rapid clicks on macSettingsBtn; async rejection shows inline error without unhandledRejection.
      macBtn.dispatch('click');
      macBtn.dispatch('click');
      expect(macSettingsCalls).toBe(1);
      expect(macBtn.disabled).toBe(true);
      expect(macBtn.getAttribute('aria-busy')).toBe('true');

      rejectMacSettings!(new Error('os settings unavailable'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
      expect(macBtn.disabled).toBe(false);
      expect(macBtn.getAttribute('aria-busy')).toBeNull();
      expect(errorBox.classList.contains('hidden')).toBe(false);
      expect(errorBox.textContent).toContain('Không thể mở Cài đặt âm thanh macOS');

      // Sync throw in openMacAudioSettings is caught by callBridgePromise and releases the lock cleanly.
      macMode = 'sync-throw';
      expect(() => macBtn.dispatch('click')).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(macSettingsCalls).toBe(2);
      expect(unhandled).toHaveLength(0);
      expect(macBtn.disabled).toBe(false);

      // Successful retry clears the macSettings error.
      macMode = 'resolve';
      macBtn.dispatch('click');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(macSettingsCalls).toBe(3);
      expect(errorBox.classList.contains('hidden')).toBe(true);
      expect(errorBox.textContent).toBe('');

      // Stale openMacAudioSettings rejection after resetPickers (cancel) must NOT write into cleared errorBox.
      macMode = 'pending-reject';
      macBtn.dispatch('click');
      expect(macSettingsCalls).toBe(4);
      cancelBtn.dispatch('click');
      rejectMacSettings!(new Error('late mac settings error'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
      expect(errorBox.classList.contains('hidden')).toBe(true);
      expect(macBtn.disabled).toBe(false);

      // 2. Sync throw in consentCopyNotice does not escape click handler and shows error feedback.
      copyMode = 'sync-throw';
      expect(() => copyBtn.dispatch('click')).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(copyCalls).toBe(1);
      expect(unhandled).toHaveLength(0);
      expect(copyStatus.classList.contains('is-error')).toBe(true);
      expect(copyStatus.textContent).toContain('Không sao chép được thông báo');

      // 3. Stale copy resolution after langToggle is dropped by monotonic copySeq.
      copyMode = 'pending';
      copyBtn.dispatch('click');
      expect(pendingCopies).toHaveLength(1);
      langToggle.dispatch('click');
      expect(copyStatus.textContent).toBe('');
      expect(copyStatus.classList.contains('is-error')).toBe(false);
      pendingCopies[0]!.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(copyStatus.textContent).toBe('');

      // 4. Stale copy rejection after resetPickers (cancel) is dropped by monotonic copySeq.
      copyBtn.dispatch('click');
      expect(pendingCopies).toHaveLength(2);
      cancelBtn.dispatch('click');
      pendingCopies[1]!.reject(new Error('late clipboard failure'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
      expect(copyStatus.textContent).toBe('');
      expect(copyStatus.classList.contains('is-error')).toBe(false);

      // 5. Re-entrant copy click while pending is deduplicated; after langToggle invalidates it, a fast retry wins and stale rejection cannot overwrite it.
      copyBtn.dispatch('click'); // pendingCopies[2] (slow)
      const callsBeforeDuplicate = copyCalls;
      copyMode = 'resolve';
      copyBtn.dispatch('click'); // blocked by synchronous copying lock
      expect(copyCalls).toBe(callsBeforeDuplicate);
      langToggle.dispatch('click'); // unlocks copyBtn and bumps copySeq
      copyBtn.dispatch('click'); // fast resolve
      expect(copyCalls).toBe(callsBeforeDuplicate + 1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(copyStatus.classList.contains('is-error')).toBe(false);
      expect(copyStatus.textContent).toContain('Đã sao chép thông báo');
      pendingCopies[2]!.reject(new Error('stale first copy'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(copyStatus.classList.contains('is-error')).toBe(false);
      expect(copyStatus.textContent).toContain('Đã sao chép thông báo');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      harness.cleanup();
    }
  });

  it('locks refreshBtn and mutation buttons while submitting or current.busy, including across onConsentState pushes (#10164)', async () => {
    let resolveStart: ((res: { ok: boolean; error?: string }) => void) | null = null;
    let resolveRefresh: ((wins: ConsentViewState['windows']) => void) | null = null;
    let refreshCalls = 0;

    const harness = makeHardeningHarness({
      consentStart: () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
      consentRefreshWindows: () => {
        refreshCalls += 1;
        return new Promise((resolve) => {
          resolveRefresh = resolve;
        });
      },
    });

    try {
      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const { byId, defaultState, pushState } = harness;
      const form = byId.get('consent-form')!;
      const titleInput = byId.get('title-input')!;
      const agendaSelect = byId.get('agenda-select')!;
      const suggestBox = byId.get('suggest-box')!;
      const refreshBtn = byId.get('refresh-btn')!;
      const quickTitleBtn = byId.get('quick-title')!;
      const windowTitleFillBtn = byId.get('window-title-fill')!;
      const suggestYes = byId.get('suggest-yes')!;
      const suggestNo = byId.get('suggest-no')!;
      const cancelBtn = byId.get('cancel-btn')!;
      const submitBtn = byId.get('submit-btn')!;

      // Initial idle state: controls are enabled.
      expect(refreshBtn.disabled).toBe(false);
      expect(quickTitleBtn.disabled).toBe(false);
      expect(windowTitleFillBtn.disabled).toBe(false);
      expect(suggestYes.disabled).toBe(false);
      expect(suggestNo.disabled).toBe(false);
      expect(suggestBox.classList.contains('hidden')).toBe(false);

      // 1. Typing title while refresh is in-flight must NOT re-enable refreshBtn prematurely.
      refreshBtn.dispatch('click');
      expect(refreshCalls).toBe(1);
      expect(refreshBtn.disabled).toBe(true);
      titleInput.value = 'Cuộc họp đang nhập';
      titleInput.dispatch('input');
      expect(refreshBtn.disabled).toBe(true);
      resolveRefresh!([...defaultState.windows]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(refreshBtn.disabled).toBe(false);

      // 2. While current.busy === true: all mutation controls and refreshBtn are disabled and clicks are ignored.
      pushState({ ...defaultState, busy: true });
      expect(refreshBtn.disabled).toBe(true);
      expect(quickTitleBtn.disabled).toBe(true);
      expect(windowTitleFillBtn.disabled).toBe(true);
      expect(suggestYes.disabled).toBe(true);
      expect(suggestNo.disabled).toBe(true);
      expect(cancelBtn.disabled).toBe(true);
      expect(submitBtn.disabled).toBe(true);

      refreshBtn.dispatch('click');
      quickTitleBtn.dispatch('click');
      windowTitleFillBtn.dispatch('click');
      suggestYes.dispatch('click');
      suggestNo.dispatch('click');
      expect(refreshCalls).toBe(1);
      expect(titleInput.value).toBe('Cuộc họp đang nhập');
      expect(agendaSelect.value).toBe('');
      expect(suggestBox.classList.contains('hidden')).toBe(false);

      // Leaving busy unlocks controls.
      pushState({ ...defaultState, busy: false });
      expect(refreshBtn.disabled).toBe(false);
      expect(quickTitleBtn.disabled).toBe(false);
      expect(windowTitleFillBtn.disabled).toBe(false);
      expect(suggestYes.disabled).toBe(false);
      expect(suggestNo.disabled).toBe(false);

      // 3. While submitting === true: refreshBtn and all mutation controls stay disabled even if onConsentState(busy: false) arrives.
      form.dispatch('submit');
      expect(refreshBtn.disabled).toBe(true);
      expect(quickTitleBtn.disabled).toBe(true);
      expect(windowTitleFillBtn.disabled).toBe(true);
      expect(suggestYes.disabled).toBe(true);
      expect(suggestNo.disabled).toBe(true);

      pushState({ ...defaultState, busy: false });
      expect(refreshBtn.disabled).toBe(true);
      expect(quickTitleBtn.disabled).toBe(true);
      expect(windowTitleFillBtn.disabled).toBe(true);
      expect(suggestYes.disabled).toBe(true);
      expect(suggestNo.disabled).toBe(true);

      refreshBtn.dispatch('click');
      quickTitleBtn.dispatch('click');
      windowTitleFillBtn.dispatch('click');
      suggestYes.dispatch('click');
      suggestNo.dispatch('click');
      expect(refreshCalls).toBe(1);
      expect(titleInput.value).toBe('Cuộc họp đang nhập');
      expect(agendaSelect.value).toBe('');
      expect(suggestBox.classList.contains('hidden')).toBe(false);

      // Settling consentStart unlocks controls in finally.
      resolveStart!({ ok: false, error: 'Tạm thời gián đoạn' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(refreshBtn.disabled).toBe(false);
      expect(quickTitleBtn.disabled).toBe(false);
      expect(windowTitleFillBtn.disabled).toBe(false);
      expect(suggestYes.disabled).toBe(false);
      expect(suggestNo.disabled).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  it('guards malformed timestamps in clockOf without rendering Invalid Date in agenda options or suggestion details (#10164)', async () => {
    const harness = makeHardeningHarness();

    try {
      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const { byId, defaultState, pushState } = harness;
      const agendaSelect = byId.get('agenda-select')!;
      const suggestDetail = byId.get('suggest-detail')!;

      // Both startsAt and endsAt invalid, with joinHost present -> omits time prefix cleanly.
      pushState({
        ...defaultState,
        agendaEvents: [
          {
            id: 'ev-bad-both',
            title: 'Họp lịch lỗi thời gian',
            startsAt: 'not-a-date',
            endsAt: 'also-invalid',
            joinHost: 'meet.google.com',
          },
          {
            id: 'ev-empty-start',
            title: 'Họp trống giờ bắt đầu',
            startsAt: '',
            endsAt: '2026-12-18T11:00:00.000Z',
            joinHost: null,
          },
        ],
        suggestedEventId: 'ev-bad-both',
      });

      expect(agendaSelect.options[1]?.textContent).toBe('Họp lịch lỗi thời gian');
      expect(agendaSelect.options[1]?.textContent).not.toContain('Invalid Date');
      expect(agendaSelect.options[2]?.textContent).toBe('Họp trống giờ bắt đầu');
      expect(agendaSelect.options[2]?.textContent).not.toContain('Invalid Date');
      expect(suggestDetail.textContent).toBe('meet.google.com');
      expect(suggestDetail.textContent).not.toContain('Invalid Date');
      expect(suggestDetail.textContent).not.toContain('đến');

      // Both invalid and joinHost null -> empty detail, zero Invalid Date.
      pushState({
        ...defaultState,
        agendaEvents: [
          {
            id: 'ev-bad-no-host',
            title: 'Họp không có liên kết',
            startsAt: 'bad-iso',
            endsAt: '',
            joinHost: null,
          },
        ],
        suggestedEventId: 'ev-bad-no-host',
      });
      expect(suggestDetail.textContent).toBe('');
      expect(suggestDetail.textContent).not.toContain('Invalid Date');

      // Valid startsAt + malformed endsAt -> renders start clock + joinHost without dangling "đến" or Invalid Date.
      pushState({
        ...defaultState,
        agendaEvents: [
          {
            id: 'ev-bad-end',
            title: 'Họp thiếu giờ kết thúc',
            startsAt: '2026-12-18T10:00:00.000Z',
            endsAt: 'invalid-end',
            joinHost: 'zoom.us',
          },
        ],
        suggestedEventId: 'ev-bad-end',
      });
      expect(suggestDetail.textContent).not.toContain('Invalid Date');
      expect(suggestDetail.textContent).not.toContain('đến');
      expect(suggestDetail.textContent).toContain('zoom.us');
      expect(agendaSelect.options[1]?.textContent).toContain(' - Họp thiếu giờ kết thúc');

      // Malformed startsAt + valid endsAt -> renders "đến <clock>" without Invalid Date.
      pushState({
        ...defaultState,
        agendaEvents: [
          {
            id: 'ev-bad-start-valid-end',
            title: 'Họp chỉ có giờ kết thúc',
            startsAt: 'invalid-start',
            endsAt: '2026-12-18T11:00:00.000Z',
            joinHost: null,
          },
        ],
        suggestedEventId: 'ev-bad-start-valid-end',
      });
      expect(suggestDetail.textContent).toMatch(/^đến /);
      expect(suggestDetail.textContent).not.toContain('Invalid Date');
    } finally {
      harness.cleanup();
    }
  });

  it('truncates cleanOfferedWindowTitle by Unicode code points without splitting surrogates and clears pendingWindowTitle/lastAudioSource in resetPickers (#10164)', async () => {
    // 1. Astral emoji at code-point index 199 (UTF-16 indices 199..200) must NOT split into a lone high surrogate.
    const emojiAtBoundary = `${'A'.repeat(199)}🚀 thêm nội dung`;
    const cleanedBoundary = cleanOfferedWindowTitle({ appName: 'Zoom', title: `${emojiAtBoundary} - Zoom Workplace` });
    expect(cleanedBoundary).not.toBeNull();
    expect(cleanedBoundary!.isWellFormed()).toBe(true);
    expect(Array.from(cleanedBoundary!)).toHaveLength(200);
    expect(cleanedBoundary!.endsWith('🚀')).toBe(true);

    // All-emoji title longer than 200 code points truncates cleanly to 200 emoji code points.
    const manyEmojis = cleanOfferedWindowTitle({ appName: 'Slack', title: '🎯'.repeat(205) });
    expect(manyEmojis).not.toBeNull();
    expect(manyEmojis!.isWellFormed()).toBe(true);
    expect(Array.from(manyEmojis!)).toHaveLength(200);

    // Pre-existing lone surrogate from malformed OS title is sanitized to well-formed UTF-16.
    const malformedTitle = cleanOfferedWindowTitle({ appName: 'Slack', title: 'Họp \uD83D tuần 48' });
    expect(malformedTitle).not.toBeNull();
    expect(malformedTitle!.isWellFormed()).toBe(true);

    // 2. resetPickers clears pendingWindowTitle (hiding chip & blocking stale fill click) and resets lastAudioSource.
    const harness = makeHardeningHarness();
    try {
      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const { byId, defaultState, pushState } = harness;
      const titleInput = byId.get('title-input')!;
      const fillWrap = byId.get('window-title-fill-wrap')!;
      const fillBtn = byId.get('window-title-fill')!;
      const fillPreview = byId.get('window-title-preview')!;
      const fallbackConfirm = byId.get('fallback-confirm')!;
      const cancelBtn = byId.get('cancel-btn')!;

      // Before cancel, window-title-fill chip is visible for pid:101 ("Họp sản phẩm").
      expect(fillWrap.classList.contains('hidden')).toBe(false);
      expect(fillPreview.textContent).toBe('Họp sản phẩm');

      // Cancel triggers resetPickers -> pendingWindowTitle cleared, chip hidden, clicking fillBtn is a no-op.
      fallbackConfirm.checked = true;
      cancelBtn.dispatch('click');
      expect(fillWrap.classList.contains('hidden')).toBe(true);
      expect(fillPreview.textContent).toBe('');
      expect(fillBtn.getAttribute('aria-label')).toBeNull();
      expect(fallbackConfirm.checked).toBe(false);
      fillBtn.dispatch('click');
      expect(titleInput.value).toBe('');

      // lastAudioSource was cleared to '' in resetPickers, so a change event on the same pid still resets fallbackConfirm.
      fallbackConfirm.checked = true;
      byId.get('window-select')!.dispatch('change');
      expect(fallbackConfirm.checked).toBe(false);

      // Next session push restores fresh window title fill cleanly, and switching window resets fallbackConfirm.
      pushState({
        ...defaultState,
        windows: [{ hwnd: '2', pid: 202, client: 'teams', appName: 'Teams', title: 'Họp phiên mới - Teams' }],
      });
      expect(fillWrap.classList.contains('hidden')).toBe(false);
      expect(fillPreview.textContent).toBe('Họp phiên mới');
      fillBtn.dispatch('click');
      expect(titleInput.value).toBe('Họp phiên mới');
    } finally {
      harness.cleanup();
    }
  });
});
