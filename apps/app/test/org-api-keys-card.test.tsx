// SPDX-License-Identifier: AGPL-3.0-only
// Component, RBAC gate, one-time secret banner, dynamic PUBLIC_URL/origin curl snippet
// (zero hardcoded domains), MFA step-up prompt, and accessibility tests for OrgApiKeysView (#10368).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { OrgApiKeyRecord } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/auth.ts', () => ({
  auth: () => ({ mfa: { listFactors: () => Promise.reject(new Error('not fetched')) } }),
  authErrorText: (e: unknown) => String(e),
  authFailure: (e: unknown) => e,
  oauthSignInConfig: () => null,
  redirectOauthMfa: () => Promise.reject(new Error('not called')),
  verifySecondFactor: () => Promise.reject(new Error('not called')),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: (e: unknown) =>
      Boolean(e && typeof e === 'object' && (e as { code?: string }).code === 'STEP_UP_REQUIRED'),
  };
});

const { OrgApiKeysView, buildEmailApiCurlExample, computeOrgApiKeyExpiresAt } = await import(
  '../src/components/org-api-keys-card.tsx'
);

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"') || tag.includes('aria-hidden="true"')) continue;
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

function makeKey(overrides: Partial<OrgApiKeyRecord> = {}): OrgApiKeyRecord {
  return {
    id: '01950000-0000-7000-8000-000000000110',
    name: 'Order Receipt Worker',
    keyPrefix: 'ludy_ak_aaaaaaaa',
    scopes: ['email:send', 'email:read'],
    createdBy: '01950000-0000-7000-8000-000000000001',
    expiresAt: '2027-06-01T00:00:00.000Z',
    revokedAt: null,
    lastUsedAt: '2026-12-19T10:00:00.000Z',
    createdAt: '2026-12-18T08:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
    ...overrides,
  };
}

function renderKeys(
  locale: 'vi' | 'en',
  role: string | null,
  items: readonly OrgApiKeyRecord[],
  opts?: {
    createdSecret?: string | null;
    createError?: unknown;
    apiOrigin?: string;
  },
): string {
  const qc = new QueryClient();
  qc.setQueryData(['auth', 'factors'], {
    totp: [{ id: 'factor-1', factor_type: 'totp', status: 'verified' }],
    all: [],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <OrgApiKeysView
          role={role}
          items={items}
          createdSecret={opts?.createdSecret ?? null}
          createError={opts?.createError ?? null}
          apiOrigin={opts?.apiOrigin ?? 'https://mail.selfhosted.example'}
          onCreate={() => {}}
          onStepUpVerified={() => {}}
          onStepUpCancel={() => {}}
          onDismissSecret={() => {}}
          onRevoke={() => {}}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('OrgApiKeysView (Settings > Connections, #10368)', () => {
  it('computes deterministic ISO expiry timestamps for presets and null for no-expiry', () => {
    const base = Date.UTC(2026, 11, 19, 0, 0, 0);
    expect(computeOrgApiKeyExpiresAt('none', base)).toBeNull();
    expect(computeOrgApiKeyExpiresAt('30d', base)).toBe('2027-01-18T00:00:00.000Z');
    expect(computeOrgApiKeyExpiresAt('90d', base)).toBe('2027-03-19T00:00:00.000Z');
    expect(computeOrgApiKeyExpiresAt('365d', base)).toBe('2027-12-19T00:00:00.000Z');
  });

  it('builds curl examples dynamically from the provided origin without hardcoded brand domains', () => {
    const snippet = buildEmailApiCurlExample('https://ludy.internal:8443/');
    expect(snippet).toContain('https://ludy.internal:8443/api/v1/email/send');
    expect(snippet).toContain('Authorization: Bearer $LUDY_API_KEY');
    expect(snippet).toContain('Idempotency-Key:');
    expect(snippet).not.toContain('ludy.vn');
    expect(snippet).not.toContain('ludy.so');
  });

  it('renders create form, paired labels, 44px targets, scope badges, and one-time secret banner for owners and admins', () => {
    const secret = `ludy_ak_${'a'.repeat(40)}`;
    const revokedKey = makeKey({
      id: '01950000-0000-7000-8000-000000000111',
      name: 'Retired Script',
      keyPrefix: 'ludy_ak_bbbbbbbb',
      scopes: ['email:read'],
      revokedAt: '2026-12-18T12:00:00.000Z',
    });

    for (const [locale, role] of [
      ['vi', 'owner'],
      ['en', 'admin'],
    ] as const) {
      const html = renderKeys(locale, role, [makeKey(), revokedKey], {
        createdSecret: secret,
        apiOrigin: 'https://api.custom-tenant.example',
      });
      expect(html).toContain('data-testid="org-api-keys-section"');
      expect(html).toContain('data-testid="org-api-key-secret-banner"');
      expect(html).toContain(secret);
      expect(html).toContain('data-slot="copy-field"');
      expect(html).toContain('data-testid="org-api-key-dismiss-btn"');
      expect(html).toContain('data-testid="org-api-key-create-form"');
      expect(html).toContain('data-testid="org-api-key-scope-email-send"');
      expect(html).toContain('data-testid="org-api-key-scope-email-read"');
      expect(html).toContain('data-testid="org-api-key-scope-email-contacts"');
      const contactsCheckboxTag = html.match(/<[^>]+data-testid="org-api-key-scope-email-contacts"[^>]*>/)?.[0] ?? '';
      expect(contactsCheckboxTag).toContain('aria-checked="false"');
      expect(html).toContain('ludy_ak_aaaaaaaa...');
      expect(html).toContain('email:send');
      expect(html).toContain('email:read');
      expect(html).toContain('email:contacts');
      expect(html).toContain('data-testid="org-api-key-revoke-btn-01950000-0000-7000-8000-000000000110"');
      expect(html).not.toContain('data-testid="org-api-key-revoke-btn-01950000-0000-7000-8000-000000000111"');
      expect(html).toContain('min-h-11');
      expect(html).not.toContain('ludy.vn');
      expect(html).not.toContain('ludy.so');
      assertPairedLabels(html);
    }
  });

  it('hides controls, secret, and key list from members and viewers', () => {
    for (const role of ['member', 'viewer', null] as const) {
      const hiddenSecret = `ludy_ak_${'c'.repeat(40)}`;
      const html = renderKeys('vi', role, [makeKey()], { createdSecret: hiddenSecret });
      expect(html).toContain('data-testid="org-api-keys-readonly-notice"');
      expect(html).not.toContain('data-testid="org-api-key-create-form"');
      expect(html).not.toContain('data-testid="org-api-key-list"');
      expect(html).not.toContain(hiddenSecret);
      expect(html).not.toContain('ludy_ak_aaaaaaaa');
      expect(html).not.toContain('<input');
    }
  });

  it('renders StepUpPrompt on STEP_UP_REQUIRED and hides it otherwise', () => {
    const cleanHtml = renderKeys('en', 'owner', [], { createError: null });
    expect(cleanHtml).not.toContain('data-testid="org-api-key-step-up"');

    const stepUpHtml = renderKeys('en', 'owner', [], { createError: { code: 'STEP_UP_REQUIRED' } });
    expect(stepUpHtml).toContain('data-testid="org-api-key-step-up"');
  });
});
