// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for calendar-oauth.ts and translation-targets.ts (#11224):
// Microsoft admin-consent URL validation, OAuth state storage guards, canonical URL return,
// bounded needsAdminConsent checks, offersWriteBack allowlist and throwing-getter safety,
// and BCP-47 langTag / hasChoice / pickedTarget normalization and deduplication.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranslationTarget } from '@ludy/kernel-contract';
import {
  adminConsentLink,
  needsAdminConsent,
  offersWriteBack,
  rememberAdminLink,
  takeAdminLink,
} from '../src/lib/calendar-oauth.ts';
import { hasChoice, langTag, pickedTarget } from '../src/lib/translation-targets.ts';

const VALID_CLIENT_ID = '00000000-0000-4000-8000-000000000001';
const VALID_REDIRECT_URI = 'https://ludy.example/calendar/oauth/microsoft_calendar/callback';
const VALID_AUTHORIZE_URL =
  `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&response_type=code&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}&scope=openid&state=st1`;
const VALID_ADMIN_LINK =
  `https://login.microsoftonline.com/organizations/adminconsent?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`;

describe('calendar-oauth hardening (#11224)', () => {
  describe('adminConsentLink', () => {
    it('builds canonical admin-consent URLs for valid https and localhost/127.0.0.1 local-dev redirect URIs', () => {
      expect(adminConsentLink(VALID_AUTHORIZE_URL)).toBe(VALID_ADMIN_LINK);

      const localhostAuth = `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=%20${VALID_CLIENT_ID}%20&redirect_uri=${encodeURIComponent('http://localhost:5173/calendar/oauth/microsoft_calendar/callback')}`;
      expect(adminConsentLink(localhostAuth)).toBe(
        `https://login.microsoftonline.com/organizations/adminconsent?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent('http://localhost:5173/calendar/oauth/microsoft_calendar/callback')}`,
      );

      const loopbackAuth = `https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent('http://127.0.0.1:8787/cb')}`;
      expect(adminConsentLink(loopbackAuth)).toBe(
        `https://login.microsoftonline.com/organizations/adminconsent?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent('http://127.0.0.1:8787/cb')}`,
      );
    });

    it('rejects non-string, empty, control-char, and oversized authorizeUrl inputs', () => {
      expect(adminConsentLink(null as unknown as string)).toBeNull();
      expect(adminConsentLink(undefined as unknown as string)).toBeNull();
      expect(adminConsentLink(123 as unknown as string)).toBeNull();
      expect(adminConsentLink({} as unknown as string)).toBeNull();
      expect(adminConsentLink('')).toBeNull();
      expect(adminConsentLink('   ')).toBeNull();
      expect(adminConsentLink(`${VALID_AUTHORIZE_URL}\n`)).toBeNull();
      expect(adminConsentLink(`${VALID_AUTHORIZE_URL}\u202e`)).toBeNull();
      expect(adminConsentLink(`${VALID_AUTHORIZE_URL}&pad=${'a'.repeat(5000)}`)).toBeNull();
    });

    it('rejects non-https scheme, wrong host, non-default port, and embedded userinfo on authorizeUrl', () => {
      expect(
        adminConsentLink(
          `http://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`,
        ),
      ).toBeNull();
      expect(
        adminConsentLink(
          `https://login.microsoftonline.com.evil.example/common/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`,
        ),
      ).toBeNull();
      expect(
        adminConsentLink(
          `https://login.microsoftonline.com:8443/common/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`,
        ),
      ).toBeNull();
      expect(
        adminConsentLink(
          `https://user@login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`,
        ),
      ).toBeNull();
      expect(
        adminConsentLink(
          `https://user:pass@login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`,
        ),
      ).toBeNull();
      expect(
        adminConsentLink(
          `https://:pass@login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`,
        ),
      ).toBeNull();
    });

    it('rejects invalid, whitespace-containing, control-char, duplicate, or oversized client_id values', () => {
      const withClientId = (rawClientId: string) =>
        `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${encodeURIComponent(rawClientId)}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`;

      expect(adminConsentLink(withClientId(''))).toBeNull();
      expect(adminConsentLink(withClientId('   '))).toBeNull();
      expect(adminConsentLink(withClientId('abc def'))).toBeNull();
      expect(adminConsentLink(withClientId('abc\ndef'))).toBeNull();
      expect(adminConsentLink(withClientId('abc\x00def'))).toBeNull();
      expect(adminConsentLink(withClientId('abc\u200bdef'))).toBeNull();
      expect(adminConsentLink(withClientId('a'.repeat(129)))).toBeNull();
      expect(
        adminConsentLink(
          `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&client_id=second&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`,
        ),
      ).toBeNull();
    });

    it('rejects unsafe redirect_uri schemes, non-localhost http, userinfo, control chars, duplicates, and oversized values', () => {
      const withRedirect = (rawRedirect: string) =>
        `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(rawRedirect)}`;

      expect(adminConsentLink(withRedirect('javascript:alert(1)'))).toBeNull();
      expect(adminConsentLink(withRedirect('data:text/html,<script>alert(1)</script>'))).toBeNull();
      expect(adminConsentLink(withRedirect('vbscript:msgbox(1)'))).toBeNull();
      expect(adminConsentLink(withRedirect('file:///etc/passwd'))).toBeNull();
      expect(adminConsentLink(withRedirect('http://ludy.example/cb'))).toBeNull();
      expect(adminConsentLink(withRedirect('http://localhost.evil.example/cb'))).toBeNull();
      expect(adminConsentLink(withRedirect('http://127.0.0.1.evil.example/cb'))).toBeNull();
      expect(adminConsentLink(withRedirect('https://user:pass@ludy.example/cb'))).toBeNull();
      expect(adminConsentLink(withRedirect('https://user@ludy.example/cb'))).toBeNull();
      expect(adminConsentLink(withRedirect('http://user@localhost:5173/cb'))).toBeNull();
      expect(adminConsentLink(withRedirect('/relative/callback'))).toBeNull();
      expect(adminConsentLink(withRedirect('https://ludy.example/cb\r\nX-Test: 1'))).toBeNull();
      expect(adminConsentLink(withRedirect('https://ludy.example/cb\u202e'))).toBeNull();
      expect(adminConsentLink(withRedirect(`https://ludy.example/${'p'.repeat(2100)}`))).toBeNull();
      // Non-ASCII redirect paths that expand past MAX_REDIRECT_URI_LENGTH after percent-encoding fail closed.
      expect(adminConsentLink(withRedirect(`https://ludy.example/${'é'.repeat(500)}`))).toBeNull();
      expect(
        adminConsentLink(
          `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}&redirect_uri=${encodeURIComponent('https://other.example/cb')}`,
        ),
      ).toBeNull();
    });
  });

  describe('rememberAdminLink and takeAdminLink', () => {
    let store: Map<string, string>;
    let getItemSpy: ReturnType<typeof vi.fn>;
    let setItemSpy: ReturnType<typeof vi.fn>;
    let removeItemSpy: ReturnType<typeof vi.fn>;
    let originalDescriptor: PropertyDescriptor | undefined;

    beforeEach(() => {
      store = new Map<string, string>();
      getItemSpy = vi.fn((k: string) => store.get(k) ?? null);
      setItemSpy = vi.fn((k: string, v: string) => {
        store.set(k, v);
      });
      removeItemSpy = vi.fn((k: string) => {
        store.delete(k);
      });
      originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
      Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        value: {
          getItem: getItemSpy,
          setItem: setItemSpy,
          removeItem: removeItemSpy,
        },
      });
    });

    afterEach(() => {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, 'sessionStorage', originalDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).sessionStorage;
      }
    });

    it('rejects invalid OAuth state keys without touching sessionStorage', () => {
      const invalidStates: unknown[] = [
        '',
        '   ',
        'st with space',
        'st\nnewline',
        'st\rreturn',
        'st\x00null',
        'st\u200bzwsp',
        's'.repeat(257),
        null,
        undefined,
        42,
        {},
      ];

      for (const badState of invalidStates) {
        rememberAdminLink(badState as string, VALID_ADMIN_LINK);
        expect(takeAdminLink(badState as string)).toBeNull();
      }

      expect(setItemSpy).not.toHaveBeenCalled();
      expect(getItemSpy).not.toHaveBeenCalled();
      expect(removeItemSpy).not.toHaveBeenCalled();
      expect(store.size).toBe(0);
    });

    it('refuses to store invalid or tampered admin-consent links on write', () => {
      const badLinks: unknown[] = [
        '',
        null,
        undefined,
        'https://evil.example/organizations/adminconsent?client_id=1&redirect_uri=https%3A%2F%2Fludy.example%2Fcb',
        'http://login.microsoftonline.com/organizations/adminconsent?client_id=1&redirect_uri=https%3A%2F%2Fludy.example%2Fcb',
        'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=1&redirect_uri=https%3A%2F%2Fludy.example%2Fcb',
        'https://login.microsoftonline.com:8443/organizations/adminconsent?client_id=1&redirect_uri=https%3A%2F%2Fludy.example%2Fcb',
        'https://user@login.microsoftonline.com/organizations/adminconsent?client_id=1&redirect_uri=https%3A%2F%2Fludy.example%2Fcb',
        'https://login.microsoftonline.com/organizations/adminconsent?client_id=1&redirect_uri=javascript%3Aalert(1)',
        'https://login.microsoftonline.com/organizations/adminconsent?client_id=&redirect_uri=https%3A%2F%2Fludy.example%2Fcb',
        'https://login.microsoftonline.com/organizations/adminconsent?client_id=1&redirect_uri=https%3A%2F%2Fludy.example%2Fcb&extra=1',
        'https://login.microsoftonline.com/organizations/adminconsent?client_id=1&redirect_uri=https%3A%2F%2Fludy.example%2Fcb#frag',
        'https://login.microsoftonline.com/organizations/adminconsent?client_id=1&redirect_uri=https%3A%2F%2Fludy.example%2Fcb#',
        `${VALID_ADMIN_LINK}\n`,
      ];

      for (const badLink of badLinks) {
        rememberAdminLink('valid-state', badLink as string);
      }

      expect(setItemSpy).not.toHaveBeenCalled();
      expect(store.size).toBe(0);
    });

    it('rejects tampered stored entries on read and returns canonical parsed.toString() for valid stored links', () => {
      store.set(
        'ludy.oauth.admin-link.bad-redirect',
        `https://login.microsoftonline.com/organizations/adminconsent?client_id=${VALID_CLIENT_ID}&redirect_uri=javascript%3Aalert(1)`,
      );
      expect(takeAdminLink('bad-redirect')).toBeNull();
      expect(store.has('ludy.oauth.admin-link.bad-redirect')).toBe(false);

      store.set(
        'ludy.oauth.admin-link.bad-port',
        `https://login.microsoftonline.com:8443/organizations/adminconsent?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`,
      );
      expect(takeAdminLink('bad-port')).toBeNull();

      store.set(
        'ludy.oauth.admin-link.bad-userinfo',
        `https://attacker@login.microsoftonline.com/organizations/adminconsent?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent(VALID_REDIRECT_URI)}`,
      );
      expect(takeAdminLink('bad-userinfo')).toBeNull();

      store.set(
        'ludy.oauth.admin-link.missing-params',
        'https://login.microsoftonline.com/organizations/adminconsent',
      );
      expect(takeAdminLink('missing-params')).toBeNull();

      // Uppercase host and default :443 port are normalized to canonical URL output.
      const nonCanonical =
        `https://LOGIN.MICROSOFTONLINE.COM:443/organizations/adminconsent?client_id=${VALID_CLIENT_ID}&redirect_uri=${encodeURIComponent('https://LUDY.EXAMPLE/calendar/oauth/microsoft_calendar/callback')}`;
      store.set('ludy.oauth.admin-link.canonical-read', nonCanonical);
      expect(takeAdminLink('canonical-read')).toBe(VALID_ADMIN_LINK);
      expect(takeAdminLink('canonical-read')).toBeNull();

      // rememberAdminLink also stores the canonical URL form.
      rememberAdminLink('canonical-write', nonCanonical);
      expect(store.get('ludy.oauth.admin-link.canonical-write')).toBe(VALID_ADMIN_LINK);
      expect(takeAdminLink('canonical-write')).toBe(VALID_ADMIN_LINK);
    });
  });

  describe('needsAdminConsent', () => {
    it('guards non-URLSearchParams inputs without throwing', () => {
      expect(needsAdminConsent('microsoft_calendar', null as unknown as URLSearchParams)).toBe(false);
      expect(needsAdminConsent('microsoft_calendar', undefined as unknown as URLSearchParams)).toBe(false);
      expect(needsAdminConsent('microsoft_calendar', 'error=consent_required' as unknown as URLSearchParams)).toBe(false);
      expect(
        needsAdminConsent(
          'microsoft_calendar',
          { get: () => 'consent_required' } as unknown as URLSearchParams,
        ),
      ).toBe(false);
      expect(needsAdminConsent(null as unknown as string, new URLSearchParams('error=consent_required'))).toBe(false);
    });

    it('trims and lowercases error before matching consent_required', () => {
      expect(needsAdminConsent('microsoft_calendar', new URLSearchParams('error=%20CONSENT_REQUIRED%20'))).toBe(true);
      expect(needsAdminConsent('microsoft_teams', new URLSearchParams('error=%09Consent_Required%0A'))).toBe(true);
      expect(needsAdminConsent('microsoft_calendar', new URLSearchParams(`error=${' '.repeat(200)}consent_required`))).toBe(false);
    });

    it('bounds error_description length before matching AADSTS codes and prevents truncation false positives', () => {
      const longPrefix = new URLSearchParams({
        error: 'access_denied',
        error_description: `${'x'.repeat(5000)} AADSTS65001: not consented`,
      });
      expect(needsAdminConsent('microsoft_calendar', longPrefix)).toBe(false);

      const longSuffix = new URLSearchParams({
        error: 'access_denied',
        error_description: `AADSTS90094: admin required ${'x'.repeat(5000)}`,
      });
      expect(needsAdminConsent('microsoft_teams', longSuffix)).toBe(true);

      // 2037 spaces + 'AADSTS650011' puts 'AADSTS65001' right at the 2048-char boundary; trailing '1' must still disqualify it.
      const boundarySplit = new URLSearchParams({
        error: 'access_denied',
        error_description: `${' '.repeat(2037)}AADSTS650011`,
      });
      expect(needsAdminConsent('microsoft_calendar', boundarySplit)).toBe(false);

      // 2037 spaces + 'AADSTS65001:' ends on a non-word character, so it remains a valid match.
      const boundaryExact = new URLSearchParams({
        error: 'access_denied',
        error_description: `${' '.repeat(2037)}AADSTS65001: admin consent`,
      });
      expect(needsAdminConsent('microsoft_calendar', boundaryExact)).toBe(true);
    });
  });

  describe('offersWriteBack', () => {
    it('fails closed on null, undefined, non-object inputs, and throwing getters', () => {
      expect(offersWriteBack(null, true)).toBe(false);
      expect(offersWriteBack(undefined, true)).toBe(false);
      expect(offersWriteBack('google' as unknown as { provider: string; status: string; canWriteBack: boolean }, true)).toBe(false);
      expect(offersWriteBack(123 as unknown as { provider: string; status: string; canWriteBack: boolean }, true)).toBe(false);

      const throwingProvider = {
        get provider(): string {
          throw new Error('boom');
        },
        status: 'active',
        canWriteBack: true,
      };
      const throwingStatus = {
        provider: 'google',
        get status(): string {
          throw new Error('boom');
        },
        canWriteBack: true,
      };
      const throwingCanWriteBack = {
        provider: 'caldav',
        status: 'active',
        get canWriteBack(): boolean {
          throw new Error('boom');
        },
      };
      const throwingGoogleCanWriteBack = {
        provider: 'google',
        status: 'active',
        get canWriteBack(): boolean {
          throw new Error('boom');
        },
      };

      expect(offersWriteBack(throwingProvider, true)).toBe(false);
      expect(offersWriteBack(throwingStatus, true)).toBe(false);
      expect(offersWriteBack(throwingCanWriteBack, true)).toBe(false);
      expect(offersWriteBack(throwingGoogleCanWriteBack, true)).toBe(false);
    });

    it('allowlists only known providers and requires strict boolean flags', () => {
      expect(offersWriteBack({ provider: 'google', status: 'active', canWriteBack: false }, true)).toBe(true);
      expect(offersWriteBack({ provider: 'microsoft', status: 'active', canWriteBack: false }, true)).toBe(true);
      expect(offersWriteBack({ provider: 'caldav', status: 'active', canWriteBack: true }, true)).toBe(true);
      expect(offersWriteBack({ provider: 'caldav', status: 'active', canWriteBack: false }, true)).toBe(false);

      expect(offersWriteBack({ provider: 'exchange', status: 'active', canWriteBack: true }, true)).toBe(false);
      expect(offersWriteBack({ provider: 'apple', status: 'active', canWriteBack: true }, true)).toBe(false);
      expect(offersWriteBack({ provider: '', status: 'active', canWriteBack: true }, true)).toBe(false);
      expect(offersWriteBack({ provider: 'GOOGLE', status: 'active', canWriteBack: true }, true)).toBe(false);
      expect(offersWriteBack({ provider: 'caldav', status: 'active', canWriteBack: 'yes' as unknown as boolean }, true)).toBe(false);
      expect(offersWriteBack({ provider: 'google', status: 'active', canWriteBack: true }, 'yes' as unknown as boolean)).toBe(false);
    });
  });
});

describe('translation-targets hardening (#11224)', () => {
  describe('langTag', () => {
    it('trims, scrubs control/invisible characters, maps zh case-insensitively to zh-Hans, and accepts valid BCP-47 tags', () => {
      expect(langTag('zh')).toBe('zh-Hans');
      expect(langTag('ZH')).toBe('zh-Hans');
      expect(langTag('  Zh  ')).toBe('zh-Hans');
      expect(langTag('\u200b\r\nzh\u202e\t')).toBe('zh-Hans');
      expect(langTag('  vi  ')).toBe('vi');
      expect(langTag('en-GB')).toBe('en-GB');
      expect(langTag('zh-Hant-TW')).toBe('zh-Hant-TW');
      expect(langTag('es-419')).toBe('es-419');
      expect(langTag('de-CH-1996')).toBe('de-CH-1996');
    });

    it('returns empty string for non-string, empty, oversized, or invalid BCP-47 tags', () => {
      expect(langTag(null as unknown as string)).toBe('');
      expect(langTag(undefined as unknown as string)).toBe('');
      expect(langTag(42 as unknown as string)).toBe('');
      expect(langTag({} as unknown as string)).toBe('');
      expect(langTag('')).toBe('');
      expect(langTag('   ')).toBe('');
      expect(langTag('\x00\u200b\u202e')).toBe('');
      expect(langTag('a')).toBe('');
      expect(langTag('123')).toBe('');
      expect(langTag('en_US')).toBe('');
      expect(langTag('en US')).toBe('');
      expect(langTag('en--US')).toBe('');
      expect(langTag('-en')).toBe('');
      expect(langTag('en-')).toBe('');
      expect(langTag('" onclick="alert(1)')).toBe('');
      expect(langTag('<script>')).toBe('');
      expect(langTag(`en-${'a'.repeat(300)}`)).toBe('');
    });
  });

  describe('hasChoice', () => {
    it('rejects non-array inputs and deduplicates normalized valid string targets', () => {
      expect(hasChoice(undefined)).toBe(false);
      expect(hasChoice(null as unknown as TranslationTarget[])).toBe(false);
      expect(hasChoice('en' as unknown as TranslationTarget[])).toBe(false);
      expect(hasChoice({ length: 3 } as unknown as TranslationTarget[])).toBe(false);

      expect(hasChoice([])).toBe(false);
      expect(hasChoice(['en'])).toBe(false);
      expect(hasChoice(['en', 'en'])).toBe(false);
      expect(hasChoice(['en', ' EN ' as unknown as TranslationTarget])).toBe(false);
      expect(hasChoice(['zh', '\u200bZH\n' as unknown as TranslationTarget])).toBe(false);
      expect(hasChoice(['en', '' as unknown as TranslationTarget, '   ' as unknown as TranslationTarget])).toBe(false);
      expect(hasChoice(['en', null as unknown as TranslationTarget, 123 as unknown as TranslationTarget, '<script>' as unknown as TranslationTarget])).toBe(false);

      expect(hasChoice(['en', 'zh'])).toBe(true);
      expect(hasChoice(['en', 'en', 'zh'])).toBe(true);
      expect(hasChoice(['  vi  ' as unknown as TranslationTarget, 'ja', '' as unknown as TranslationTarget])).toBe(true);
    });
  });

  describe('pickedTarget', () => {
    it('guards non-string picked and non-array targets without throwing and matches valid normalized entries', () => {
      expect(pickedTarget(undefined, ['en', 'zh'])).toBeUndefined();
      expect(pickedTarget(null as unknown as TranslationTarget, ['en', 'zh'])).toBeUndefined();
      expect(pickedTarget(123 as unknown as TranslationTarget, [123 as unknown as TranslationTarget, 'en'])).toBeUndefined();
      expect(pickedTarget('en', undefined)).toBeUndefined();
      expect(pickedTarget('en', null as unknown as TranslationTarget[])).toBeUndefined();
      expect(pickedTarget('e' as unknown as TranslationTarget, 'en' as unknown as TranslationTarget[])).toBeUndefined();
      expect(pickedTarget('en', { includes: () => true } as unknown as TranslationTarget[])).toBeUndefined();

      expect(pickedTarget('zh', ['en', 'zh'])).toBe('zh');
      expect(pickedTarget('  zh  ' as unknown as TranslationTarget, ['en', 'zh'])).toBe('zh');
      expect(pickedTarget('\u200bZH\n' as unknown as TranslationTarget, ['en', 'zh'])).toBe('zh');
      expect(pickedTarget('zh', [null as unknown as TranslationTarget, '  zh  ' as unknown as TranslationTarget, 'en'])).toBe('zh');
      expect(pickedTarget('ko', ['en', 'zh'])).toBeUndefined();
      expect(pickedTarget('' as unknown as TranslationTarget, ['' as unknown as TranslationTarget, 'en'])).toBeUndefined();
      expect(pickedTarget('<script>' as unknown as TranslationTarget, ['<script>' as unknown as TranslationTarget, 'en'])).toBeUndefined();
    });
  });
});
