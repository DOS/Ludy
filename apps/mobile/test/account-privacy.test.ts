// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mobile Phase 2c Account & Privacy model, split-origin Cloud routing, safe URL derivation,
// role gating, full local wipe on disconnect, and UI accessibility / i18n compliance (issue #5660).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  APP_VERSION,
  CLOUD_API_ORIGIN,
  CLOUD_APP_ORIGIN,
  LUDY_HOME_URL,
  PRIVACY_POLICY_URL,
  resolveWebAppOrigin,
  serverPolicy,
} from '../src/config.ts';
import { MESSAGES, createTranslator } from '../src/i18n.ts';
import {
  buildAccountWebUrl,
  canManagePersonalData,
  disconnectDeviceAndWipe,
  formatSafeServerHost,
  resolveAppVersion,
  resolveSafeLegalLink,
  roleLabelKey,
  wipeLocalMobileData,
} from '../src/screens/account/model.ts';
import { SERVER } from './helpers.ts';

describe('account metadata, split-origin routing, & safe URL derivation', () => {
  it('resolves app version safely with APP_VERSION fallback', () => {
    expect(resolveAppVersion()).toBe(APP_VERSION);
    expect(resolveAppVersion('')).toBe(APP_VERSION);
    expect(resolveAppVersion('  0.2.5  ')).toBe('0.2.5');
  });

  it('masks/normalizes server host strictly to origin without paths, queries, or credentials', () => {
    expect(formatSafeServerHost(`${SERVER}/`)).toBe(SERVER);
    expect(formatSafeServerHost('http://localhost:8080/')).toBe('http://localhost:8080');
    expect(formatSafeServerHost('https://user:pass@api.example.test')).toBeNull();
    expect(formatSafeServerHost('https://api.example.test/o/acme?x=1')).toBeNull();
    expect(formatSafeServerHost('javascript:alert(1)')).toBeNull();
    expect(formatSafeServerHost('data:text/html,<script>alert(1)</script>')).toBeNull();
  });

  it('resolves split-origin Ludy Cloud web SPA origin and keeps self-hosted single origins intact', () => {
    expect(resolveWebAppOrigin(CLOUD_API_ORIGIN, null)).toBe(CLOUD_APP_ORIGIN);
    expect(resolveWebAppOrigin(`${CLOUD_API_ORIGIN}/`, '')).toBe(CLOUD_APP_ORIGIN);
    expect(resolveWebAppOrigin(CLOUD_API_ORIGIN, 'https://staging-app.ludy.vn/')).toBe('https://staging-app.ludy.vn');
    expect(resolveWebAppOrigin('https://ludy.congty.vn', null)).toBe('https://ludy.congty.vn');
    expect(resolveWebAppOrigin('http://localhost:8080', null)).toBe('http://localhost:8080');

    // Rejects unsafe or malformed explicit/server URLs.
    expect(resolveWebAppOrigin(CLOUD_API_ORIGIN, 'http://app.evil.example')).toBeNull();
    expect(resolveWebAppOrigin(CLOUD_API_ORIGIN, 'https://user:pass@app.ludy.vn')).toBeNull();
    expect(resolveWebAppOrigin(CLOUD_API_ORIGIN, 'javascript:alert(1)')).toBeNull();
    expect(resolveWebAppOrigin(CLOUD_API_ORIGIN, 'https://app.ludy.vn/o/extra')).toBeNull();
    expect(resolveWebAppOrigin('http://api.example.test', null)).toBeNull();
  });

  it('derives org-scoped portal URLs on split Cloud origin and single-origin self-hosted servers', () => {
    const cloudPolicy = serverPolicy(CLOUD_API_ORIGIN, undefined);
    expect(buildAccountWebUrl(CLOUD_API_ORIGIN, 'acme-co', 'personal-data', cloudPolicy, null)).toBe(
      `${CLOUD_APP_ORIGIN}/o/acme-co/personal-data`,
    );
    expect(buildAccountWebUrl(CLOUD_API_ORIGIN, 'acme-co', 'org-offboarding', cloudPolicy, null)).toBe(
      `${CLOUD_APP_ORIGIN}/o/acme-co/settings/data`,
    );
    expect(buildAccountWebUrl(CLOUD_API_ORIGIN, 'acme-co', 'security-sessions', cloudPolicy, null)).toBe(
      `${CLOUD_APP_ORIGIN}/o/acme-co/settings/security`,
    );
    expect(buildAccountWebUrl(CLOUD_API_ORIGIN, 'acme-co', 'personal-data', cloudPolicy, 'https://beta.ludy.vn')).toBe(
      'https://beta.ludy.vn/o/acme-co/personal-data',
    );

    const custom = serverPolicy(undefined, '1');
    expect(buildAccountWebUrl('https://ludy.congty.vn', 'acme-co', 'personal-data', custom, null)).toBe(
      'https://ludy.congty.vn/o/acme-co/personal-data',
    );
    expect(buildAccountWebUrl('http://127.0.0.1:8080', 'dev-co', 'personal-data', custom, null)).toBe(
      'http://127.0.0.1:8080/o/dev-co/personal-data',
    );
  });

  it('handles null orgSlug safely and rejects invalid non-null orgSlugs, unsafe URLs, or disallowed origins', () => {
    const policy = serverPolicy(SERVER, undefined);
    expect(buildAccountWebUrl(SERVER, null, 'personal-data', policy, null)).toBe(`${SERVER}/`);
    expect(buildAccountWebUrl(SERVER, null, 'security-sessions', policy, null)).toBe(`${SERVER}/`);
    expect(buildAccountWebUrl(SERVER, null, 'org-offboarding', policy, null)).toBeNull();

    expect(buildAccountWebUrl('https://evil.example', 'acme-co', 'personal-data', policy, null)).toBeNull();
    expect(buildAccountWebUrl('http://api.example.test', 'acme-co', 'personal-data')).toBeNull();
    expect(buildAccountWebUrl('javascript:alert(1)', 'acme-co', 'personal-data')).toBeNull();
    expect(buildAccountWebUrl('data:text/plain,hi', 'acme-co', 'personal-data')).toBeNull();
    expect(buildAccountWebUrl(SERVER, '../other', 'personal-data', policy, null)).toBeNull();
    expect(buildAccountWebUrl(SERVER, '', 'personal-data', policy, null)).toBeNull();
    expect(buildAccountWebUrl(CLOUD_API_ORIGIN, 'acme-co', 'personal-data', serverPolicy(CLOUD_API_ORIGIN, undefined), 'javascript:alert(1)')).toBeNull();
  });

  it('resolves legal links strictly on https://ludy.vn without dead /terms 404 route', () => {
    expect(resolveSafeLegalLink('privacy')).toEqual({
      url: PRIVACY_POLICY_URL,
      allowedOrigin: 'https://ludy.vn',
    });
    expect(resolveSafeLegalLink('home')).toEqual({
      url: LUDY_HOME_URL,
      allowedOrigin: 'https://ludy.vn',
    });
  });

  it('maps every organization role to a valid localized label key and gates personal-data web link to owner/admin', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    for (const role of ['owner', 'admin', 'member', 'viewer'] as const) {
      const key = roleLabelKey(role);
      expect(tVi(key).trim().length).toBeGreaterThan(0);
      expect(tEn(key).trim().length).toBeGreaterThan(0);
    }

    expect(canManagePersonalData('owner')).toBe(true);
    expect(canManagePersonalData('admin')).toBe(true);
    expect(canManagePersonalData('member')).toBe(false);
    expect(canManagePersonalData('viewer')).toBe(false);
    expect(canManagePersonalData(null)).toBe(false);
    expect(canManagePersonalData(undefined)).toBe(false);
  });
});

describe('disconnect & full local data wipe', () => {
  it('signs out and clears SecureStore, capture queue, contacts cache, approvals, conversations, AI and query caches', async () => {
    const order: string[] = [];
    const deps = {
      signOut: vi.fn(async () => {
        order.push('signOut');
      }),
      clearQueryCache: vi.fn(() => {
        order.push('query');
      }),
      clearDeploymentAi: vi.fn(() => {
        order.push('ai');
      }),
      clearApprovalsCache: vi.fn(async () => {
        order.push('approvals');
      }),
      clearContactsCache: vi.fn(async () => {
        order.push('contacts');
      }),
      clearConversationsCache: vi.fn(async () => {
        order.push('conversations');
      }),
      clearMeetingsCache: vi.fn(async () => {
        order.push('meetings');
      }),
      clearMeetingRecordingQueue: vi.fn(async () => {
        order.push('meetingRecordingQueue');
      }),
      clearCaptureQueue: vi.fn(async () => {
        order.push('capture');
      }),
    };

    await disconnectDeviceAndWipe(deps);

    expect(deps.signOut).toHaveBeenCalledTimes(1);
    expect(deps.clearQueryCache).toHaveBeenCalledTimes(1);
    expect(deps.clearDeploymentAi).toHaveBeenCalledTimes(1);
    expect(deps.clearApprovalsCache).toHaveBeenCalledTimes(1);
    expect(deps.clearContactsCache).toHaveBeenCalledTimes(1);
    expect(deps.clearConversationsCache).toHaveBeenCalledTimes(1);
    expect(deps.clearMeetingsCache).toHaveBeenCalledTimes(1);
    expect(deps.clearMeetingRecordingQueue).toHaveBeenCalledTimes(1);
    expect(deps.clearCaptureQueue).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe('signOut');
  });

  it('still clears remaining local caches if one storage clear fails or signOut rejects', async () => {
    const clearCaptureQueue = vi.fn(async () => {
      throw new Error('disk busy');
    });
    const clearContactsCache = vi.fn(async () => undefined);
    const clearQueryCache = vi.fn();

    await expect(
      wipeLocalMobileData({
        clearQueryCache,
        clearDeploymentAi: vi.fn(),
        clearApprovalsCache: vi.fn(async () => undefined),
        clearContactsCache,
        clearConversationsCache: vi.fn(async () => undefined),
        clearMeetingsCache: vi.fn(async () => undefined),
        clearCaptureQueue,
      }),
    ).resolves.toBeUndefined();

    expect(clearQueryCache).toHaveBeenCalledTimes(1);
    expect(clearCaptureQueue).toHaveBeenCalledTimes(1);
    expect(clearContactsCache).toHaveBeenCalledTimes(1);

    const contacts2 = vi.fn(async () => undefined);
    await expect(
      disconnectDeviceAndWipe({
        signOut: vi.fn(async () => {
          throw new Error('signout failed');
        }),
        clearQueryCache: vi.fn(),
        clearDeploymentAi: vi.fn(),
        clearApprovalsCache: vi.fn(async () => undefined),
        clearContactsCache: contacts2,
        clearConversationsCache: vi.fn(async () => undefined),
        clearMeetingsCache: vi.fn(async () => undefined),
        clearCaptureQueue: vi.fn(async () => undefined),
      }),
    ).rejects.toThrow('signout failed');
    expect(contacts2).toHaveBeenCalledTimes(1);
  });
});

describe('Account & Privacy screen wiring, role parity, compliance, and accessibility', () => {
  const mobileRoot = join(import.meta.dirname, '..');
  const configSource = readFileSync(join(mobileRoot, 'src', 'config.ts'), 'utf8');
  const screensSource = readFileSync(join(mobileRoot, 'src', 'ui', 'screens.tsx'), 'utf8');
  const accountScreenSource = readFileSync(join(mobileRoot, 'src', 'screens', 'account', 'AccountPrivacyScreen.tsx'), 'utf8');

  it('wires AccountPrivacyScreen into HomeScreen with >= 48px touch target and preserves the 4 tabs', () => {
    expect(screensSource).toContain('AccountPrivacyScreen');
    expect(screensSource).toContain("t('account.openButtonA11y')");
    expect(screensSource).toContain('minHeight: 48');
    expect(screensSource).toContain('minWidth: 48');
    expect(screensSource).toContain("activeTab === 'approvals'");
    expect(screensSource).toContain("activeTab === 'conversations'");
    expect(screensSource).toContain("activeTab === 'capture'");
    expect(screensSource).toContain("activeTab === 'contacts'");
  });

  it('gates personal-data web link to owner/admin and avoids dead /terms link and IAP/billing references', () => {
    expect(accountScreenSource).toContain('canManagePersonalData(role)');
    expect(accountScreenSource).toContain("t('account.erasureOpenPersonalData')");
    expect(accountScreenSource).toContain("t('account.erasureAdminOnlyHint')");
    expect(accountScreenSource).toContain('resolveWebAppOrigin(serverUrl)');
    expect(configSource).not.toContain('/terms');
    expect(accountScreenSource).not.toContain('/terms');

    for (const locale of ['vi', 'en'] as const) {
      const cat = MESSAGES[locale];
      expect(cat['account.erasureKeepLegal']).toMatch(/keep_legal/);
      expect(cat['account.erasureKeepLegal']).toMatch(/133/);
      expect(cat['account.erasureOrgNote']).toMatch(/MFA/);
      expect(cat['account.erasureAdminOnlyHint']).toMatch(/ludy\.vn\/privacy/);
    }
    expect(accountScreenSource).not.toMatch(/in-app purchase|StoreKit|BillingClient|subscribe|pricing/i);
  });
});
