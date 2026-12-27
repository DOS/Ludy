// SPDX-License-Identifier: AGPL-3.0-only
// Invariant security tests for dual-domain OAuth returnOrigin validation and open-redirect rejection (#13286).
// Keep this directory self-contained: no imports from outside test/invariant/ besides the app's own source.
import { describe, expect, it } from 'vitest';
import { resolveAllowedReturnOrigin, zOAuthReturnOriginInput } from '../../src/auth-oauth-attempt.ts';

describe('resolveAllowedReturnOrigin (#13286)', () => {
  const CANONICAL = 'https://app.ludy.vn';
  const ALIAS = 'https://app.ludy.so';
  const ALLOWED = [CANONICAL, ALIAS] as const;

  it('accepts an exact allowlisted alias origin different from canonical APP_URL', () => {
    expect(resolveAllowedReturnOrigin(ALIAS, ALLOWED, CANONICAL)).toBe(ALIAS);
  });

  it('returns null when the initiating origin is already canonical APP_URL', () => {
    expect(resolveAllowedReturnOrigin(CANONICAL, ALLOWED, CANONICAL)).toBeNull();
  });

  it('rejects any non-allowlisted origin, spoofed prefix/suffix, path/query/userinfo smuggling, and scheme downgrade', () => {
    for (const bad of [
      null,
      undefined,
      '',
      '   ',
      'https://evil.example',
      'https://app.ludy.so.evil.example',
      'https://evil-app.ludy.so',
      'https://app.ludy.so/',
      'https://app.ludy.so/channels/oauth/meta_ads/callback',
      'https://app.ludy.so?next=https://evil.example',
      'https://app.ludy.so#frag',
      'https://user:pass@app.ludy.so',
      'http://app.ludy.so',
      'javascript:alert(1)',
      'data:text/html,hi',
      'null',
    ]) {
      expect(resolveAllowedReturnOrigin(bad, ALLOWED, CANONICAL), String(bad)).toBeNull();
    }
  });

  it('forbids https -> http downgrade even if an http origin were mistakenly present in allowedOrigins', () => {
    expect(resolveAllowedReturnOrigin('http://localhost:5173', [CANONICAL, 'http://localhost:5173'], CANONICAL)).toBeNull();
    // On a local http deployment, an allowlisted http alias origin is allowed.
    expect(
      resolveAllowedReturnOrigin(
        'http://127.0.0.1:5173',
        ['http://localhost:5173', 'http://127.0.0.1:5173'],
        'http://localhost:5173',
      ),
    ).toBe('http://127.0.0.1:5173');
  });
});

describe('zOAuthReturnOriginInput (#13286)', () => {
  const validState = 'A'.repeat(43);

  it('accepts channel, ad, and github_app providers with 43-char base64url state', () => {
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'meta_ads', state: validState }).success).toBe(true);
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'facebook_page', state: validState }).success).toBe(true);
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'github_app', state: validState }).success).toBe(true);
  });

  it('rejects unknown providers, malformed state, and extra keys', () => {
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'evil_provider', state: validState }).success).toBe(false);
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'meta_ads', state: 'short' }).success).toBe(false);
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'meta_ads', state: `${'A'.repeat(42)}!` }).success).toBe(false);
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'meta_ads', state: validState, extra: true }).success).toBe(false);
  });
});
