// SPDX-License-Identifier: AGPL-3.0-only
// Config, compose/.env.example wiring, expiry parser, and pilot-check reminders for Meta *_PREVIOUS signature cutover (#5969, #6020).
// Security invariant tests for signature rejection, per-app isolation, expiry fail-closed, and deletion hash preservation live in apps/kernel/test/invariant/meta-previous-cutover.test.ts.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import {
  META_PREVIOUS_APP_SPECS,
  isMetaPreviousSignatureAllowed,
  parseMetaPreviousUntilMs,
} from '../src/meta-previous-signatures.ts';
import { checkEnv } from '../src/pilot-check.ts';

const BASE = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef', AUTH_ISSUER: 'ludy-auth', WEB_DIST: '/nonexistent' };
const PAGES_CUR = 'pages-current-secret-0123456789ab';
const PAGES_PREV = 'pages-previous-secret-0123456789a';
const IG_CUR = 'ig-current-secret-0123456789abcdef';
const THREADS_PREV = 'threads-previous-secret-012345678';
const WA_PREV = 'whatsapp-previous-secret-01234567';

describe('CHANNEL_META_PREVIOUS_SIGNATURES config, compose wiring, and pilot-check (#5969, #6020)', () => {
  it('defaults to true when unset or empty, accepts false, and rejects invalid values', () => {
    expect(loadConfig({ ...BASE }).CHANNEL_META_PREVIOUS_SIGNATURES).toBe('true');
    expect(loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES: '' }).CHANNEL_META_PREVIOUS_SIGNATURES).toBe('true');
    expect(loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES: 'true' }).CHANNEL_META_PREVIOUS_SIGNATURES).toBe('true');
    expect(loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES: 'false' }).CHANNEL_META_PREVIOUS_SIGNATURES).toBe('false');
    expect(() => loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES: 'yes' })).toThrow(/CHANNEL_META_PREVIOUS_SIGNATURES/);
    expect(() => loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES: 'FALSE' })).toThrow(/CHANNEL_META_PREVIOUS_SIGNATURES/);
  });

  it('validates per-app cutover flags, ISO-8601 expiry timestamps, and shared Meta app ID consistency', () => {
    const cfg = loadConfig({
      ...BASE,
      CHANNEL_META_APP_ID: '100001',
      CHANNEL_META_APP_SECRET: PAGES_CUR,
      CHANNEL_INSTAGRAM_APP_ID: '100002',
      CHANNEL_INSTAGRAM_APP_SECRET: IG_CUR,
      CHANNEL_META_PREVIOUS_SIGNATURES: 'false',
      CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL: '2026-12-05T12:00:00Z',
      CHANNEL_META_APP_PREVIOUS_SIGNATURES: 'false',
      CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES: 'true',
      CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL: '2026-12-06T19:00:00+07:00',
      CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES: 'true',
      CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES: 'false',
      CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES: 'false',
      CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES: 'true',
    });
    expect(cfg.CHANNEL_META_PREVIOUS_SIGNATURES).toBe('false');
    expect(cfg.CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL).toBe('2026-12-05T12:00:00Z');
    expect(cfg.CHANNEL_META_APP_PREVIOUS_SIGNATURES).toBe('false');
    expect(cfg.CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES).toBe('true');
    expect(cfg.CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL).toBe('2026-12-06T19:00:00+07:00');
    expect(cfg.CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES).toBe('true');
    expect(cfg.CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES).toBe('false');
    expect(cfg.CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES).toBe('false');
    expect(cfg.CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES).toBe('true');

    // When Pages is unset, mismatched Pages vs Instagram cutover or expiry settings must throw.
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_INSTAGRAM_APP_ID: '100002',
        CHANNEL_INSTAGRAM_APP_SECRET: IG_CUR,
        CHANNEL_META_APP_PREVIOUS_SIGNATURES: 'false',
        CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES: 'true',
      }),
    ).toThrow(/CHANNEL_META_APP_PREVIOUS_SIGNATURES is not CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES/);
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_INSTAGRAM_APP_ID: '100002',
        CHANNEL_INSTAGRAM_APP_SECRET: IG_CUR,
        CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL: '2026-12-06T00:00:00Z',
        CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL: '2026-12-07T00:00:00Z',
      }),
    ).toThrow(/CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL is not CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL/);

    // Malformed timestamps (missing offset, invalid calendar date, non-date) must throw.
    for (const bad of ['2026-12-05T12:00:00', '2026-02-30T00:00:00Z', 'tomorrow', '2026-12-05']) {
      expect(() => loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL: bad })).toThrow(/CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL/);
      expect(() => loadConfig({ ...BASE, CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES_UNTIL: bad })).toThrow(
        /CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES_UNTIL/,
      );
    }

    // Invalid per-app booleans must throw.
    expect(() => loadConfig({ ...BASE, CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES: 'FALSE' })).toThrow(/CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES/);

    // Conflicting settings on shared Meta app IDs must throw, while identical instants in different offsets are accepted.
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_META_APP_ID: '123456',
        CHANNEL_META_APP_SECRET: PAGES_CUR,
        CHANNEL_META_APP_SECRET_PREVIOUS: PAGES_PREV,
        CHANNEL_META_ADS_APP_ID: '123456',
        CHANNEL_META_ADS_APP_SECRET: PAGES_CUR,
        CHANNEL_META_ADS_APP_SECRET_PREVIOUS: PAGES_PREV,
        CHANNEL_META_APP_PREVIOUS_SIGNATURES: 'false',
        CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES: 'true',
      }),
    ).toThrow(/CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES must match CHANNEL_META_APP_PREVIOUS_SIGNATURES/);

    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_META_APP_ID: '123456',
        CHANNEL_META_APP_SECRET: PAGES_CUR,
        CHANNEL_META_APP_SECRET_PREVIOUS: PAGES_PREV,
        CHANNEL_META_ADS_APP_ID: '123456',
        CHANNEL_META_ADS_APP_SECRET: PAGES_CUR,
        CHANNEL_META_ADS_APP_SECRET_PREVIOUS: PAGES_PREV,
        CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL: '2026-12-06T00:00:00Z',
        CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL: '2026-12-07T00:00:00Z',
      }),
    ).toThrow(/CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL must match CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL/);

    // Same instant expressed in +07:00 and Z matches for shared app IDs.
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_META_APP_ID: '123456',
        CHANNEL_META_APP_SECRET: PAGES_CUR,
        CHANNEL_META_APP_SECRET_PREVIOUS: PAGES_PREV,
        CHANNEL_META_ADS_APP_ID: '123456',
        CHANNEL_META_ADS_APP_SECRET: PAGES_CUR,
        CHANNEL_META_ADS_APP_SECRET_PREVIOUS: PAGES_PREV,
        CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL: '2026-12-06T00:00:00Z',
        CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL: '2026-12-06T07:00:00+07:00',
      }),
    ).not.toThrow();
  });

  it('parses expiry instants strictly and fails closed when expired or malformed', () => {
    const untilIso = '2026-12-06T12:00:00Z';
    const untilMs = Date.UTC(2026, 11, 6, 12, 0, 0);
    expect(parseMetaPreviousUntilMs(untilIso)).toBe(untilMs);
    expect(parseMetaPreviousUntilMs('2026-12-06T19:00:00+07:00')).toBe(untilMs);
    expect(parseMetaPreviousUntilMs('2026-02-29T00:00:00Z')).toBeNull();
    expect(parseMetaPreviousUntilMs('2026-12-06T12:00:00')).toBeNull();
    expect(parseMetaPreviousUntilMs('')).toBeNull();
    expect(parseMetaPreviousUntilMs(Number.NaN)).toBeNull();

    // Valid future window allows previous signatures until the boundary, then fails closed at/after expiry.
    expect(isMetaPreviousSignatureAllowed({ verifyPreviousUntil: untilIso, now: untilMs - 1 })).toBe(true);
    expect(isMetaPreviousSignatureAllowed({ verifyPreviousUntil: untilIso, now: untilMs })).toBe(false);
    expect(isMetaPreviousSignatureAllowed({ verifyPreviousUntil: untilIso, now: untilMs + 1 })).toBe(false);

    // Explicit false overrides a future window; malformed window fails closed; per-app overrides fallback.
    expect(isMetaPreviousSignatureAllowed({ verifyPrevious: false, verifyPreviousUntil: untilIso, now: untilMs - 10_000 })).toBe(false);
    expect(isMetaPreviousSignatureAllowed({ verifyPreviousUntil: 'not-a-date', now: untilMs - 10_000 })).toBe(false);
    expect(
      isMetaPreviousSignatureAllowed({
        verifyPrevious: true,
        verifyPreviousUntil: untilIso,
        fallback: false,
        now: untilMs - 1,
      }),
    ).toBe(true);
    expect(
      isMetaPreviousSignatureAllowed({
        fallback: true,
        fallbackUntil: untilIso,
        now: untilMs,
      }),
    ).toBe(false);
  });

  it('wires all global and per-app cutover/expiry vars in docker-compose.yml and .env.example and validates pilot-check consistently', () => {
    const compose = readFileSync(fileURLToPath(new URL('../../../docker-compose.yml', import.meta.url)), 'utf8');
    const example = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8');
    expect(compose).toContain('CHANNEL_META_PREVIOUS_SIGNATURES: ${CHANNEL_META_PREVIOUS_SIGNATURES:-true}');
    expect(compose).toContain('CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL: ${CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL:-}');
    expect(example).toMatch(/^CHANNEL_META_PREVIOUS_SIGNATURES=true$/m);
    expect(example).toMatch(/^CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL=$/m);
    for (const spec of META_PREVIOUS_APP_SPECS) {
      expect(compose).toContain(`${spec.envPrefix}_PREVIOUS_SIGNATURES: \${${spec.envPrefix}_PREVIOUS_SIGNATURES:-}`);
      expect(compose).toContain(`${spec.envPrefix}_PREVIOUS_SIGNATURES_UNTIL: \${${spec.envPrefix}_PREVIOUS_SIGNATURES_UNTIL:-}`);
      expect(example).toMatch(new RegExp(`^${spec.envPrefix}_PREVIOUS_SIGNATURES=$`, 'm'));
      expect(example).toMatch(new RegExp(`^${spec.envPrefix}_PREVIOUS_SIGNATURES_UNTIL=$`, 'm'));
    }

    const ready = { ...BASE, COMPOSE_FILE: 'docker-compose.yml:compose.pilot.yml:docker-compose.override.yml:compose.host.yml' };
    const preCutover = checkEnv({ ...ready, CHANNEL_META_APP_SECRET_PREVIOUS: PAGES_PREV } as Record<string, string>).find((r) => r.item === 'Meta app secret rotation');
    expect(preCutover?.message).toContain('CHANNEL_META_PREVIOUS_SIGNATURES=false');
    expect(preCutover?.message).toContain('CHANNEL_META_APP_PREVIOUS_SIGNATURES=false');
    expect(preCutover?.message).not.toContain(PAGES_PREV);

    const postCutover = checkEnv({
      ...ready,
      CHANNEL_META_APP_SECRET_PREVIOUS: PAGES_PREV,
      CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS: WA_PREV,
      CHANNEL_META_PREVIOUS_SIGNATURES: 'false',
    } as Record<string, string>);
    const metaReminder = postCutover.find((r) => r.item === 'Meta app secret rotation');
    const waReminder = postCutover.find((r) => r.item === 'WhatsApp app secret rotation');
    expect(metaReminder?.message).toContain('pre-rotation data deletion hashes only');
    expect(metaReminder?.message).not.toContain(PAGES_PREV);
    expect(waReminder?.message).toContain('CHANNEL_META_PREVIOUS_SIGNATURES=false');
    expect(waReminder?.message).not.toContain(WA_PREV);

    // Mixed per-app cutover + timed expiry in pilot-check: Pages cut over, Threads active until future timestamp, WhatsApp expired.
    const now = Date.UTC(2026, 11, 5, 12, 0, 0);
    const mixed = checkEnv(
      {
        ...ready,
        CHANNEL_META_APP_SECRET_PREVIOUS: PAGES_PREV,
        CHANNEL_META_APP_PREVIOUS_SIGNATURES: 'false',
        CHANNEL_THREADS_APP_SECRET_PREVIOUS: THREADS_PREV,
        CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES: 'true',
        CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES_UNTIL: '2026-12-06T12:00:00Z',
        CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS: WA_PREV,
        CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES_UNTIL: '2026-12-05T11:00:00Z',
      } as Record<string, string>,
      now,
    );
    const mixedMeta = mixed.find((r) => r.item === 'Meta app secret rotation');
    const expiredWa = mixed.find((r) => r.item === 'WhatsApp app secret rotation');
    expect(mixedMeta?.message).toContain('CHANNEL_META_APP_SECRET_PREVIOUS is set for pre-rotation data deletion hashes only');
    expect(mixedMeta?.message).toContain('CHANNEL_THREADS_APP_SECRET_PREVIOUS still accepts webhook/deletion signatures');
    expect(mixedMeta?.message).toContain('until 2026-12-06T12:00:00Z');
    expect(mixedMeta?.message).not.toContain(PAGES_PREV);
    expect(mixedMeta?.message).not.toContain(THREADS_PREV);
    expect(expiredWa?.message).toContain('already rejected');
    expect(expiredWa?.message).toContain('expired');
    expect(expiredWa?.message).not.toContain(WA_PREV);

    // Case-sensitive parity with loadConfig(): uppercase FALSE and malformed *_UNTIL must fail without printing raw values.
    const invalidUpper = checkEnv({
      ...ready,
      CHANNEL_META_APP_SECRET_PREVIOUS: PAGES_PREV,
      CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS: WA_PREV,
      CHANNEL_META_PREVIOUS_SIGNATURES: 'FALSE',
      CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL: 'bad-expiry-token',
    } as Record<string, string>);
    const invalidFail = invalidUpper.find((r) => r.item === 'Meta app secret rotation' && r.status === 'fail' && r.message.includes('CHANNEL_META_PREVIOUS_SIGNATURES '));
    const invalidUntilFail = invalidUpper.find((r) => r.item === 'Meta app secret rotation' && r.status === 'fail' && r.message.includes('CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL'));
    const invalidManual = invalidUpper.find((r) => r.item === 'Meta app secret rotation' && r.status === 'manual');
    const waUpper = invalidUpper.find((r) => r.item === 'WhatsApp app secret rotation');
    expect(invalidFail?.message).toContain('CHANNEL_META_PREVIOUS_SIGNATURES has an invalid value');
    expect(invalidFail?.message).not.toContain('FALSE');
    expect(invalidUntilFail?.message).toContain('CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL has an invalid value');
    expect(invalidUntilFail?.message).not.toContain('bad-expiry-token');
    expect(invalidManual?.message).not.toContain('pre-rotation data deletion hashes only');
    expect(waUpper?.message).not.toContain('already rejected');
  });
});
