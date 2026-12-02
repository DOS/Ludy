// SPDX-License-Identifier: AGPL-3.0-only
// Config, compose/.env.example wiring, and pilot-check reminders for CHANNEL_META_PREVIOUS_SIGNATURES (#5969).
// Security invariant tests for signature rejection and deletion hash preservation live in apps/kernel/test/invariant/meta-previous-cutover.test.ts.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { checkEnv } from '../src/pilot-check.ts';

const BASE = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef', AUTH_ISSUER: 'ludy-auth', WEB_DIST: '/nonexistent' };
const PAGES_PREV = 'pages-previous-secret-0123456789a';
const WA_PREV = 'whatsapp-previous-secret-01234567';

describe('CHANNEL_META_PREVIOUS_SIGNATURES config, compose wiring, and pilot-check (#5969)', () => {
  it('defaults to true when unset or empty, accepts false, and rejects invalid values', () => {
    expect(loadConfig({ ...BASE }).CHANNEL_META_PREVIOUS_SIGNATURES).toBe('true');
    expect(loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES: '' }).CHANNEL_META_PREVIOUS_SIGNATURES).toBe('true');
    expect(loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES: 'true' }).CHANNEL_META_PREVIOUS_SIGNATURES).toBe('true');
    expect(loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES: 'false' }).CHANNEL_META_PREVIOUS_SIGNATURES).toBe('false');
    expect(() => loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES: 'yes' })).toThrow(/CHANNEL_META_PREVIOUS_SIGNATURES/);
    expect(() => loadConfig({ ...BASE, CHANNEL_META_PREVIOUS_SIGNATURES: 'FALSE' })).toThrow(/CHANNEL_META_PREVIOUS_SIGNATURES/);
  });

  it('wires CHANNEL_META_PREVIOUS_SIGNATURES in docker-compose.yml and .env.example and validates pilot-check consistently', () => {
    const compose = readFileSync(fileURLToPath(new URL('../../../docker-compose.yml', import.meta.url)), 'utf8');
    const example = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8');
    expect(compose).toContain('CHANNEL_META_PREVIOUS_SIGNATURES: ${CHANNEL_META_PREVIOUS_SIGNATURES:-true}');
    expect(example).toMatch(/^CHANNEL_META_PREVIOUS_SIGNATURES=true$/m);

    const ready = { ...BASE, COMPOSE_FILE: 'docker-compose.yml:compose.pilot.yml:docker-compose.override.yml:compose.host.yml' };
    const preCutover = checkEnv({ ...ready, CHANNEL_META_APP_SECRET_PREVIOUS: PAGES_PREV } as Record<string, string>).find((r) => r.item === 'Meta app secret rotation');
    expect(preCutover?.message).toContain('CHANNEL_META_PREVIOUS_SIGNATURES=false');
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

    // Case-sensitive parity with loadConfig(): uppercase FALSE must fail and must not report cutover active.
    const invalidUpper = checkEnv({
      ...ready,
      CHANNEL_META_APP_SECRET_PREVIOUS: PAGES_PREV,
      CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS: WA_PREV,
      CHANNEL_META_PREVIOUS_SIGNATURES: 'FALSE',
    } as Record<string, string>);
    const invalidFail = invalidUpper.find((r) => r.item === 'Meta app secret rotation' && r.status === 'fail');
    const invalidManual = invalidUpper.find((r) => r.item === 'Meta app secret rotation' && r.status === 'manual');
    const waUpper = invalidUpper.find((r) => r.item === 'WhatsApp app secret rotation');
    expect(invalidFail?.message).toContain('CHANNEL_META_PREVIOUS_SIGNATURES has an invalid value');
    expect(invalidFail?.message).not.toContain('FALSE');
    expect(invalidManual?.message).not.toContain('pre-rotation data deletion hashes only');
    expect(waUpper?.message).not.toContain('already rejected');
  });
});
