// SPDX-License-Identifier: AGPL-3.0-only
// The popup's two languages (#3008): English has every key Vietnamese has (and no other), no text is empty, the consent step keeps its three confirmations in both, and the
// language is chosen from the browser's: English for English, Vietnamese for anything else.
import { describe, expect, it, vi } from 'vitest';
import { ENGLISH, T, VIETNAMESE, browserLanguage, chooseStrings, type BrowserLanguageEnv } from '../src/strings.ts';

const paths = (value: unknown, prefix = ''): string[] =>
  typeof value === 'string' ? [prefix] : Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => paths(inner, prefix === '' ? key : `${prefix}.${key}`));
const texts = (value: unknown): string[] => (typeof value === 'string' ? [value] : Object.values(value as Record<string, unknown>).flatMap(texts));

describe('popup strings', () => {
  it('English has exactly the keys Vietnamese has', () => {
    expect(paths(ENGLISH).sort()).toEqual(paths(VIETNAMESE).sort());
  });

  it('no text is empty, and English is not Vietnamese left untranslated (apart from the brand)', () => {
    expect(texts(ENGLISH).every((t) => t.trim() !== '')).toBe(true);
    expect(texts(VIETNAMESE).every((t) => t.trim() !== '')).toBe(true);
    const same = paths(ENGLISH).filter((path) => {
      const get = (s: unknown) => path.split('.').reduce((v, k) => (v as Record<string, unknown>)[k], s) as string;
      return get(ENGLISH) === get(VIETNAMESE);
    });
    expect(same.sort()).toEqual(['title']);
  });

  it('removes legacy own-server and popup device-note strings (#5224)', () => {
    for (const removed of ['setupTitle', 'cloud', 'selfHosted', 'addressPlaceholder', 'save', 'changeAddress', 'signInDeviceNote', 'signOutNote']) {
      expect(Object.hasOwn(ENGLISH, removed)).toBe(false);
      expect(Object.hasOwn(VIETNAMESE, removed)).toBe(false);
    }
    expect(ENGLISH.signInSubtitle).toContain('Ludy Cloud');
    expect(VIETNAMESE.signInSubtitle).toContain('Ludy Cloud');
    expect(ENGLISH.connectedCountdown).toContain('{seconds}');
    expect(VIETNAMESE.connectedCountdown).toContain('{seconds}');
  });

  it('has clear reopen hint wording for first-use activeTab in both languages (#3742, #9537)', () => {
    expect(ENGLISH.clipReopenRequired).toMatch(/toolbar/i);
    expect(ENGLISH.clipReopenRequired).toMatch(/reopen/i);
    expect(VIETNAMESE.clipReopenRequired).toMatch(/thanh công cụ/);
    expect(VIETNAMESE.clipReopenRequired).toMatch(/mở lại/);
    expect(ENGLISH.meetingsReopenRequired).toMatch(/reopen/i);
    expect(VIETNAMESE.meetingsReopenRequired).toMatch(/mở lại/);
    expect(ENGLISH.starting).toBe('Starting...');
    expect(VIETNAMESE.starting).toBe('Đang bắt đầu...');
    for (const strings of [ENGLISH, VIETNAMESE]) {
      expect(strings.starting).not.toContain('\u2014');
      expect(strings.meetingsReopenRequired).not.toContain('\u2014');
      expect(strings.videoMissing).not.toContain('\u2014');
      expect(strings.videoMissing.length).toBeGreaterThan(0);
    }
  });

  it('the consent step has its method choices and the confirmation in both languages', () => {
    for (const strings of [ENGLISH, VIETNAMESE]) {
      expect(Object.keys(strings.consentMethods).sort()).toEqual(['in_call_chat', 'in_invite', 'in_writing', 'told_at_start']);
      expect(strings.consentConfirm.length).toBeGreaterThan(20);
      expect(strings.blockers.consentAgreed.length).toBeGreaterThan(0);
    }
  });

  it('includes live quick-tag, countdown, and recent filter strings with required placeholders and zero em dashes (#9708)', () => {
    for (const strings of [ENGLISH, VIETNAMESE]) {
      expect(strings.recNoteTimestampTitle).toContain('{time}');
      expect(strings.recNoteTimestampFrozenTitle).toContain('{time}');
      expect(strings.recNotesCount).toContain('{count}');
      expect(strings.agendaCountdown.inMinutes).toContain('{minutes}');
      expect(strings.agendaCountdown.inHours).toContain('{hours}');
      expect(strings.agendaCountdown.inHoursMinutes).toContain('{hours}');
      expect(strings.agendaCountdown.inHoursMinutes).toContain('{minutes}');
      expect(Object.keys(strings.recentFilters).sort()).toEqual(['all', 'error', 'processing', 'ready']);
      expect(Object.keys(strings.recentFilterEmpty).sort()).toEqual(['all', 'error', 'processing', 'ready']);
      for (const value of texts(strings)) {
        expect(value).not.toContain('\u2014');
      }
    }
  });

  it('includes pre-meeting prep copy, overdue, agenda refresh, and recent link share strings with placeholders (#9716)', () => {
    const countKeys = [
      'agendaPrepCountActionOne',
      'agendaPrepCountActionMany',
      'agendaPrepCountDecisionOne',
      'agendaPrepCountDecisionMany',
    ] as const;
    const plainKeys = [
      'agendaRefresh',
      'agendaRefreshing',
      'agendaPrepOverdue',
      'agendaPrepCopy',
      'agendaPrepCopied',
      'agendaPrepCopyFailed',
      'recentCopyLink',
      'recentLinkCopied',
      'recentLinkCopyFailed',
    ] as const;
    for (const key of [...countKeys, ...plainKeys]) {
      expect(ENGLISH[key]).not.toBe(VIETNAMESE[key]);
    }
    for (const strings of [ENGLISH, VIETNAMESE]) {
      for (const key of countKeys) {
        expect(strings[key]).toContain('{count}');
        expect(strings[key].length).toBeLessThanOrEqual(75);
      }
      for (const key of plainKeys) {
        expect(strings[key].trim().length).toBeGreaterThan(0);
        expect(strings[key].length).toBeLessThanOrEqual(75);
      }
    }
  });

  it('includes 1-click re-detect, pre-recording readiness, and capture-mode pill strings with zero em dashes (#9840)', () => {
    const titleKeys = ['liveRedetectUpdated', 'liveRedetectKeptManual'] as const;
    const plainKeys = [
      'liveRedetect',
      'liveRedetecting',
      'liveRedetectLabel',
      'liveRedetectNotFound',
      'readinessLabel',
      'readinessMicReady',
      'readinessMicPrompt',
      'readinessMicAllow',
      'readinessMicBlocked',
      'readinessTabRestricted',
      'recModeGroupLabel',
      'recModeTabAndMic',
      'recModeTabOnly',
      'recModeWithVideo',
      'recModeAudioOnly',
    ] as const;
    for (const key of [...titleKeys, ...plainKeys]) {
      expect(ENGLISH[key]).not.toBe(VIETNAMESE[key]);
    }
    for (const strings of [ENGLISH, VIETNAMESE]) {
      for (const key of titleKeys) {
        expect(strings[key]).toContain('{title}');
        expect(strings[key]).not.toContain('\u2014');
      }
      for (const key of plainKeys) {
        expect(strings[key].trim().length).toBeGreaterThan(0);
        expect(strings[key]).not.toContain('\u2014');
      }
    }
  });

  it.each([
    ['en', ENGLISH],
    ['en-US', ENGLISH],
    ['en-GB', ENGLISH],
    ['EN_us', ENGLISH],
    ['  en-US  ', ENGLISH],
    ['en-Latn-US', ENGLISH],
    ['en-001', ENGLISH],
    ['en-US-x-twain', ENGLISH],
    ['en-12345678', ENGLISH],
    ['vi', VIETNAMESE],
    ['vi-VN', VIETNAMESE],
    ['fr', VIETNAMESE],
    ['de-DE', VIETNAMESE],
    ['enx', VIETNAMESE],
    ['', VIETNAMESE],
    ['   ', VIETNAMESE],
    [undefined, VIETNAMESE],
    [null, VIETNAMESE],
    ['en-', VIETNAMESE],
    ['en_', VIETNAMESE],
    ['en--US', VIETNAMESE],
    ['en-_US', VIETNAMESE],
    ['en-US-', VIETNAMESE],
    ['en-!!!', VIETNAMESE],
    ['en-123456789', VIETNAMESE],
    ['en-1234567890', VIETNAMESE],
    ['en US', VIETNAMESE],
    ['en/US', VIETNAMESE],
    ['en-\nfoo', VIETNAMESE],
    ['en\n', VIETNAMESE],
    ['\ten-US', VIETNAMESE],
    ['en\r', VIETNAMESE],
    ['en-US\u0000', VIETNAMESE],
    ['en-\u007F', VIETNAMESE],
    ['en-\u0085', VIETNAMESE],
    ['en-\u202E', VIETNAMESE],
    ['\u202Een-US', VIETNAMESE],
    ['en-US\u200E', VIETNAMESE],
    ['en-US\u200F', VIETNAMESE],
    ['en-US\u2066', VIETNAMESE],
    ['en-\u061C', VIETNAMESE],
    ['\uFEFFen', VIETNAMESE],
    ['en\u00A0', VIETNAMESE],
    [`en${'-us'.repeat(50)}`, VIETNAMESE],
  ])('the browser language %j gives the right words', (language, expected) => {
    expect(chooseStrings(language)).toBe(expected);
  });

  it('rejects non-string runtime inputs in chooseStrings (#10469)', () => {
    for (const invalid of [123, true, {}, ['en'], Symbol('en')]) {
      expect(chooseStrings(invalid as unknown as string)).toBe(VIETNAMESE);
    }
  });

  it('includes 1-tap Moment Bookmark labels, status announcements, and remembered consent hint with zero em dashes (#12365)', () => {
    expect(VIETNAMESE.recMomentTags).toEqual({
      important: 'Quan trọng',
      action: 'Việc cần làm',
      decision: 'Quyết định',
      pricing: 'Giá/Chốt',
    });
    expect(ENGLISH.recMomentTags).toEqual({
      important: 'Important',
      action: 'Action',
      decision: 'Decision',
      pricing: 'Pricing/Deal',
    });
    expect(VIETNAMESE.consentRemembered).toBe('Đã nhớ từ lần trước');
    expect(ENGLISH.consentRemembered).toBe('Remembered from last time');
    for (const strings of [ENGLISH, VIETNAMESE]) {
      expect(strings.recMomentSaved).toContain('{time}');
      expect(strings.recMomentSaved).toContain('{tag}');
      expect(strings.recMomentSaved).not.toContain('\u2014');
      expect(strings.consentRemembered).not.toContain('\u2014');
      expect(strings.recQuickTagGroupLabel).not.toContain('\u2014');
    }
  });

  it('uses null-prototype catalogs and nested maps so prototype keys resolve to undefined (#10469)', () => {
    const nestedMapKeys = [
      'agendaCountdown',
      'summaryTemplates',
      'meetingLanguages',
      'meetingVisibilities',
      'consentMethods',
      'recMomentTags',
      'recentStatus',
      'recentFilters',
      'recentFilterEmpty',
      'captureKinds',
      'lostReasons',
      'blockers',
    ] as const;
    const protoKeys = ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf'] as const;

    const discoveredNested = Object.entries(VIETNAMESE)
      .filter(([, value]) => typeof value === 'object' && value !== null)
      .map(([key]) => key)
      .sort();
    expect(discoveredNested).toEqual([...nestedMapKeys].sort());

    for (const catalog of [VIETNAMESE, ENGLISH, T]) {
      expect(Object.getPrototypeOf(catalog)).toBeNull();
      const rootRecord = catalog as unknown as Record<string, unknown>;
      for (const key of protoKeys) {
        expect(rootRecord[key]).toBeUndefined();
        expect(key in catalog).toBe(false);
        expect(Object.hasOwn(catalog, key)).toBe(false);
      }
      expect(Object.keys(catalog).length).toBeGreaterThan(0);
      expect(Object.hasOwn(catalog, 'title')).toBe(true);

      for (const mapKey of nestedMapKeys) {
        const nested = catalog[mapKey];
        expect(Object.getPrototypeOf(nested)).toBeNull();
        const nestedRecord = nested as unknown as Record<string, unknown>;
        for (const key of protoKeys) {
          expect(nestedRecord[key]).toBeUndefined();
          expect(key in nested).toBe(false);
          expect(Object.hasOwn(nested, key)).toBe(false);
        }
        expect(Object.keys(nested).length).toBeGreaterThan(0);
        expect(Object.values(nested).length).toBe(Object.entries(nested).length);
      }
    }

    expect((T.blockers as unknown as Record<string, unknown>).toString).toBeUndefined();
    expect((T.lostReasons as unknown as Record<string, unknown>).constructor).toBeUndefined();
  });

  it('deep-freezes VIETNAMESE, ENGLISH, T, and every nested lookup map (#10469)', () => {
    for (const catalog of [VIETNAMESE, ENGLISH, T]) {
      expect(Object.isFrozen(catalog)).toBe(true);
      for (const value of Object.values(catalog)) {
        if (typeof value === 'object' && value !== null) {
          expect(Object.isFrozen(value)).toBe(true);
        }
      }
      expect(() => {
        (catalog as unknown as Record<string, unknown>).title = 'mutated';
      }).toThrow(TypeError);
      expect(() => {
        (catalog as unknown as Record<string, unknown>).injected = 'x';
      }).toThrow(TypeError);
      expect(() => {
        (catalog.blockers as unknown as Record<string, unknown>).invalid = 'mutated';
      }).toThrow(TypeError);
      expect(() => {
        (catalog.lostReasons as unknown as Record<string, unknown>).injected = 'x';
      }).toThrow(TypeError);
    }
  });

  it('hardens browserLanguage fallbacks across chrome.i18n, navigator.language, and navigator.languages (#10469)', () => {
    expect(
      browserLanguage({
        chrome: { i18n: { getUILanguage: () => 'vi-VN' } },
        navigator: { language: 'en-US', languages: ['en-GB'] },
      }),
    ).toBe('vi-VN');

    // Preserve `this` binding on chrome.i18n.getUILanguage().
    expect(
      browserLanguage({
        chrome: {
          i18n: {
            locale: 'en-GB',
            getUILanguage(this: { locale: string }) {
              return this.locale;
            },
          },
        },
      }),
    ).toBe('en-GB');

    // Blank, whitespace-only, undefined, non-string, or throwing chrome.i18n falls through to navigator.language.
    for (const chromeValue of [
      undefined,
      null,
      {},
      { i18n: null },
      { i18n: { getUILanguage: 'not-a-fn' } },
      { i18n: { getUILanguage: () => '' } },
      { i18n: { getUILanguage: () => '   \t\n ' } },
      { i18n: { getUILanguage: () => undefined } },
      { i18n: { getUILanguage: () => null } },
      { i18n: { getUILanguage: () => 42 } },
      { i18n: { getUILanguage: () => ({}) } },
      {
        i18n: {
          getUILanguage: () => {
            throw new Error('i18n blocked');
          },
        },
      },
      {
        get i18n() {
          throw new Error('i18n getter blocked');
        },
      },
    ]) {
      expect(browserLanguage({ chrome: chromeValue, navigator: { language: 'en-US' } })).toBe('en-US');
    }

    // Blank, non-string, or throwing navigator.language falls through to first non-empty navigator.languages entry.
    expect(
      browserLanguage({
        chrome: { i18n: { getUILanguage: () => '   ' } },
        navigator: {
          language: '  ',
          languages: ['', '  ', null, undefined, 123, 'en-GB', 'vi'],
        },
      }),
    ).toBe('en-GB');

    expect(
      browserLanguage({
        navigator: {
          get language() {
            throw new Error('navigator.language blocked');
          },
          languages: ['  ', 'en-AU'],
        },
      }),
    ).toBe('en-AU');

    // Sparse arrays and throwing element getters in navigator.languages are skipped safely.
    const sparse: unknown[] = [];
    sparse[2] = 'en-CA';
    expect(browserLanguage({ navigator: { language: '', languages: sparse } })).toBe('en-CA');

    const throwingList: unknown[] = [];
    Object.defineProperty(throwingList, 0, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('slot blocked');
      },
    });
    throwingList[1] = 'en-NZ';
    expect(browserLanguage({ navigator: { language: '', languages: throwingList } })).toBe('en-NZ');

    // Throwing chrome/navigator/languages getters and invalid shapes return undefined (VIETNAMESE fallback).
    const throwingEnv: BrowserLanguageEnv = {
      get chrome() {
        throw new Error('chrome getter blocked');
      },
      get navigator() {
        throw new Error('navigator getter blocked');
      },
    };
    expect(browserLanguage(throwingEnv)).toBeUndefined();
    expect(chooseStrings(browserLanguage(throwingEnv))).toBe(VIETNAMESE);

    expect(
      browserLanguage({
        navigator: {
          language: '',
          get languages() {
            throw new Error('languages getter blocked');
          },
        },
      }),
    ).toBeUndefined();

    expect(browserLanguage({ navigator: { language: 123, languages: 'en-US' } })).toBeUndefined();
    expect(browserLanguage(null as unknown as BrowserLanguageEnv)).toBeUndefined();
  });

  it('never crashes module initialization when global chrome or navigator getters throw (#10469)', async () => {
    const origChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    try {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        get() {
          throw new Error('sandboxed chrome');
        },
      });
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          get language() {
            throw new Error('sandboxed navigator.language');
          },
          languages: ['', 'en-GB'],
        },
      });
      vi.resetModules();
      const enMod = await import('../src/strings.ts');
      expect(enMod.T).toBe(enMod.ENGLISH);

      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        get() {
          throw new Error('sandboxed navigator');
        },
      });
      vi.resetModules();
      const viMod = await import('../src/strings.ts');
      expect(viMod.T).toBe(viMod.VIETNAMESE);
    } finally {
      if (origChrome) Object.defineProperty(globalThis, 'chrome', origChrome);
      else delete (globalThis as Record<string, unknown>).chrome;
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
      else delete (globalThis as Record<string, unknown>).navigator;
      vi.resetModules();
    }
  });
});
