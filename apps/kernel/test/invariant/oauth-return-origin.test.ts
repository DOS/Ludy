// SPDX-License-Identifier: AGPL-3.0-only
// Invariant security tests for dual-domain OAuth returnOrigin validation and open-redirect rejection (#13286).
// Keep this directory self-contained: no imports from outside test/invariant/ besides the app's own source.
import { describe, expect, it } from 'vitest';
import {
  canResolveOAuthAttemptRole,
  resolveAllowedReturnOrigin,
  zOAuthReturnOriginInput,
} from '../../src/auth-oauth-attempt.ts';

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

  it('accepts channel, ad, github_app, calendar, mail, rep_mailbox, meetings, bank_feed, and marketplace providers with 43-char base64url state', () => {
    for (const provider of [
      'meta_ads',
      'facebook_page',
      'youtube',
      'github_app',
      'google_calendar',
      'microsoft_calendar',
      'mail_gmail',
      'mail_outlook',
      'rep_mailbox_gmail',
      'rep_mailbox_outlook',
      'google_meet',
      'zoom',
      'microsoft_teams',
      'bank_gocardless',
      'marketplace_lazada',
      'marketplace_tiktok_shop',
      'marketplace_shopee',
    ]) {
      expect(zOAuthReturnOriginInput.safeParse({ provider, state: validState }).success, provider).toBe(true);
    }
  });

  it('rejects unknown providers, malformed state, and extra keys', () => {
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'evil_provider', state: validState }).success).toBe(false);
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'gmail', state: validState }).success).toBe(false);
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'meta_ads', state: 'short' }).success).toBe(false);
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'meta_ads', state: `${'A'.repeat(42)}!` }).success).toBe(false);
    expect(zOAuthReturnOriginInput.safeParse({ provider: 'meta_ads', state: validState, extra: true }).success).toBe(false);
  });
});

describe('canResolveOAuthAttemptRole (#13595)', () => {
  it('enforces owner-only for ad-write providers, owner/admin for org integrations, and owner/admin/member for personal calendar/meeting/rep-mailbox providers', () => {
    for (const adWrite of ['metawrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads'] as const) {
      expect(canResolveOAuthAttemptRole(adWrite, 'owner')).toBe(true);
      expect(canResolveOAuthAttemptRole(adWrite, 'admin')).toBe(false);
      expect(canResolveOAuthAttemptRole(adWrite, 'member')).toBe(false);
      expect(canResolveOAuthAttemptRole(adWrite, 'viewer')).toBe(false);
    }
    for (const orgAdmin of [
      'facebook_page',
      'youtube',
      'meta_ads',
      'github_app',
      'mail_gmail',
      'mail_outlook',
      'bank_gocardless',
      'marketplace_shopee',
    ] as const) {
      expect(canResolveOAuthAttemptRole(orgAdmin, 'owner')).toBe(true);
      expect(canResolveOAuthAttemptRole(orgAdmin, 'admin')).toBe(true);
      expect(canResolveOAuthAttemptRole(orgAdmin, 'member')).toBe(false);
      expect(canResolveOAuthAttemptRole(orgAdmin, 'viewer')).toBe(false);
    }
    for (const editor of [
      'google_calendar',
      'microsoft_calendar',
      'google_meet',
      'zoom',
      'microsoft_teams',
      'rep_mailbox_gmail',
      'rep_mailbox_outlook',
    ] as const) {
      expect(canResolveOAuthAttemptRole(editor, 'owner')).toBe(true);
      expect(canResolveOAuthAttemptRole(editor, 'admin')).toBe(true);
      expect(canResolveOAuthAttemptRole(editor, 'member')).toBe(true);
      expect(canResolveOAuthAttemptRole(editor, 'viewer')).toBe(false);
      expect(canResolveOAuthAttemptRole(editor, '')).toBe(false);
    }
  });
});
