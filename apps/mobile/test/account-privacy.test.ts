// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mobile Phase 2c Account & Privacy model, safe URL derivation, full local wipe on disconnect,
// and UI accessibility / i18n compliance (issue #5660).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { APP_VERSION, PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL, serverPolicy } from '../src/config.ts';
import { MESSAGES, createTranslator } from '../src/i18n.ts';
import {
  buildAccountWebUrl,
  disconnectDeviceAndWipe,
  formatSafeServerHost,
  resolveAppVersion,
  resolveSafeLegalLink,
  roleLabelKey,
  wipeLocalMobileData,
} from '../src/screens/account/model.ts';
import { SERVER } from './helpers.ts';

describe('account metadata & safe URL derivation', () => {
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

  it('derives org-scoped portal URLs for personal-data, org-offboarding, and security-sessions', () => {
    const policy = serverPolicy(SERVER, undefined);
    expect(buildAccountWebUrl(SERVER, 'acme-co', 'personal-data', policy)).toBe(`${SERVER}/o/acme-co/personal-data`);
    expect(buildAccountWebUrl(SERVER, 'acme-co', 'org-offboarding', policy)).toBe(`${SERVER}/o/acme-co/settings/data`);
    expect(buildAccountWebUrl(SERVER, 'acme-co', 'security-sessions', policy)).toBe(`${SERVER}/o/acme-co/settings/security`);

    // Loopback HTTP dev server is permitted when policy allows custom servers.
    const custom = serverPolicy(undefined, '1');
    expect(buildAccountWebUrl('http://127.0.0.1:8080', 'dev-co', 'personal-data', custom)).toBe(
      'http://127.0.0.1:8080/o/dev-co/personal-data',
    );
  });

  it('handles null orgSlug safely and rejects unsafe URLs or disallowed server origins', () => {
    const policy = serverPolicy(SERVER, undefined);
    expect(buildAccountWebUrl(SERVER, null, 'personal-data', policy)).toBe(`${SERVER}/`);
    expect(buildAccountWebUrl(SERVER, null, 'security-sessions', policy)).toBe(`${SERVER}/`);
    expect(buildAccountWebUrl(SERVER, null, 'org-offboarding', policy)).toBeNull();

    expect(buildAccountWebUrl('https://evil.example', 'acme-co', 'personal-data', policy)).toBeNull();
    expect(buildAccountWebUrl('http://api.example.test', 'acme-co', 'personal-data')).toBeNull();
    expect(buildAccountWebUrl('javascript:alert(1)', 'acme-co', 'personal-data')).toBeNull();
    expect(buildAccountWebUrl('data:text/plain,hi', 'acme-co', 'personal-data')).toBeNull();
    expect(buildAccountWebUrl(SERVER, '../other', 'personal-data', policy)).toBeNull();
    expect(buildAccountWebUrl(SERVER, '', 'personal-data', policy)).toBeNull();
  });

  it('resolves legal links strictly on https://ludy.vn', () => {
    expect(resolveSafeLegalLink('privacy')).toEqual({
      url: PRIVACY_POLICY_URL,
      allowedOrigin: 'https://ludy.vn',
    });
    expect(resolveSafeLegalLink('terms')).toEqual({
      url: TERMS_OF_SERVICE_URL,
      allowedOrigin: 'https://ludy.vn',
    });
  });

  it('maps every organization role to a valid localized label key', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    for (const role of ['owner', 'admin', 'member', 'viewer'] as const) {
      const key = roleLabelKey(role);
      expect(tVi(key).trim().length).toBeGreaterThan(0);
      expect(tEn(key).trim().length).toBeGreaterThan(0);
    }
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
        clearCaptureQueue: vi.fn(async () => undefined),
      }),
    ).rejects.toThrow('signout failed');
    expect(contacts2).toHaveBeenCalledTimes(1);
  });
});

describe('Account & Privacy screen wiring, compliance, and accessibility', () => {
  const mobileRoot = join(import.meta.dirname, '..');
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

  it('includes keep_legal statutory retention and MFA step-up disclosure in both vi and en, with zero IAP/billing links', () => {
    for (const locale of ['vi', 'en'] as const) {
      const cat = MESSAGES[locale];
      expect(cat['account.erasureKeepLegal']).toMatch(/keep_legal/);
      expect(cat['account.erasureKeepLegal']).toMatch(/133/);
      expect(cat['account.erasureOrgNote']).toMatch(/MFA/);
    }
    expect(accountScreenSource).not.toMatch(/in-app purchase|StoreKit|BillingClient|subscribe|pricing/i);
  });
});
