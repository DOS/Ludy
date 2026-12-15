// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 93 (#8994): calm grouped Settings Hub navigation
// and 1-glance Workspace Readiness Checklist on /$slug/sign/settings.
import { COWORKER_ROSTER } from '@ludy/kernel-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { SignSettingsReadinessBar } from '../src/components/sign/sign-settings-readiness-bar.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignCaSettingsResult } from '../src/lib/sign-api.ts';
import {
  SIGN_SETTINGS_TAB_ID_BY_KIND,
  buildSignSettingsReadiness,
  groupSignSettingsNav,
  type SignSettingsNavItem,
  type SignSettingsReadinessInput,
} from '../src/lib/sign-settings-readiness.ts';
import { SignSettingsPage } from '../src/routes/sign-settings.tsx';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({
            queryKey: ['ai', 'meter'],
            queryFn: () => Promise.reject(new Error('not fetched in static render')),
          }),
        },
      },
      org: {
        get: {
          queryOptions: () => ({
            queryKey: ['org', 'get'],
            queryFn: () => Promise.reject(new Error('not fetched in static render')),
          }),
        },
      },
    },
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
  };
});

const EMPTY_INPUT: SignSettingsReadinessInput = {
  hasPersonalSignature: false,
  activeOrgStampCount: 0,
  brandingConfigured: false,
  hasDepositProfile: false,
  activePlaybookRuleCount: 0,
  reminderSettingsConfigured: false,
  activeWebhookCount: 0,
  activeApiKeyCount: 0,
};

const ALL_NAV_ITEMS: readonly SignSettingsNavItem[] = [
  { id: 'settings-branding', kind: 'branding', label: 'Branding' },
  { id: 'settings-reminders', kind: 'reminders', label: 'Reminders' },
  { id: 'settings-profiles', kind: 'profiles', label: 'Profiles' },
  { id: 'settings-deposit', kind: 'deposit', label: 'Deposit' },
  { id: 'settings-playbook', kind: 'playbook', label: 'Playbook' },
  { id: 'settings-api-keys', kind: 'api-keys', label: 'API Keys' },
  { id: 'settings-ca', kind: 'ca', label: 'CA' },
  { id: 'settings-webhooks', kind: 'webhooks', label: 'Webhooks' },
];

describe('sign-settings-readiness pure helpers (Slice 93, #8994)', () => {
  it('scores 0/5 when nothing is configured and recommends profiles first', () => {
    const result = buildSignSettingsReadiness(EMPTY_INPUT);
    expect(result.completedCount).toBe(0);
    expect(result.totalCount).toBe(5);
    expect(result.percent).toBe(0);
    expect(result.nextRecommendedTab).toBe('profiles');
    expect(result.items.map((i) => i.id)).toEqual([
      'signature',
      'stamp',
      'branding',
      'guardrails',
      'automation',
    ]);
  });

  it('counts guardrails via either VietQR deposit or active playbook rules, and automation via reminders/webhooks/API keys', () => {
    const viaPlaybookAndWebhook = buildSignSettingsReadiness({
      ...EMPTY_INPUT,
      hasPersonalSignature: true,
      activePlaybookRuleCount: 2,
      activeWebhookCount: 1,
    });
    expect(viaPlaybookAndWebhook.completedCount).toBe(3);
    expect(viaPlaybookAndWebhook.percent).toBe(60);
    expect(viaPlaybookAndWebhook.nextRecommendedTab).toBe('profiles');

    const viaApiKey = buildSignSettingsReadiness({
      ...EMPTY_INPUT,
      hasPersonalSignature: true,
      activeOrgStampCount: 1,
      brandingConfigured: true,
      hasDepositProfile: true,
      activeApiKeyCount: 1,
    });
    expect(viaApiKey.completedCount).toBe(5);
    expect(viaApiKey.percent).toBe(100);
    expect(viaApiKey.nextRecommendedTab).toBeNull();
  });

  it('handles non-finite or non-positive counts defensively', () => {
    const result = buildSignSettingsReadiness({
      ...EMPTY_INPUT,
      activeOrgStampCount: Number.NaN,
      activePlaybookRuleCount: -1,
      activeWebhookCount: 0,
      activeApiKeyCount: Number.NEGATIVE_INFINITY,
    });
    expect(result.completedCount).toBe(0);
    expect(result.percent).toBe(0);
  });

  it('respects viewer RBAC availableTabKinds by hiding inaccessible jumps and routing guardrails to playbook', () => {
    const viewerTabs = ['branding', 'reminders', 'playbook', 'api-keys', 'ca', 'webhooks'] as const;
    const result = buildSignSettingsReadiness({
      ...EMPTY_INPUT,
      availableTabKinds: viewerTabs,
    });
    const byId = Object.fromEntries(result.items.map((item) => [item.id, item]));
    expect(byId.signature?.accessible).toBe(false);
    expect(byId.stamp?.accessible).toBe(false);
    expect(byId.branding?.accessible).toBe(true);
    expect(byId.guardrails?.targetTabKind).toBe('playbook');
    expect(byId.guardrails?.targetTabId).toBe(SIGN_SETTINGS_TAB_ID_BY_KIND.playbook);
    expect(byId.guardrails?.accessible).toBe(true);
    expect(result.nextRecommendedTab).toBe('branding');
  });

  it('groups navigation items into 3 balanced sections while preserving every tab kind and relative order', () => {
    const groups = groupSignSettingsNav(ALL_NAV_ITEMS);
    expect(groups.map((g) => g.id)).toEqual(['identity', 'workflow', 'compliance']);
    expect(groups[0]?.items.map((i) => i.kind)).toEqual(['branding', 'profiles']);
    expect(groups[1]?.items.map((i) => i.kind)).toEqual(['reminders', 'deposit', 'playbook']);
    expect(groups[2]?.items.map((i) => i.kind)).toEqual(['api-keys', 'ca', 'webhooks']);
    expect(groupSignSettingsNav([])).toEqual([]);
  });
});

describe('SignSettingsReadinessBar & SignSettingsPage SSR (Slice 93, #8994)', () => {
  it('renders readiness bar in vi and en with deduplicated jump pills, min-h-11 targets, coworker tip, and empty live region', () => {
    const readiness = buildSignSettingsReadiness({
      ...EMPTY_INPUT,
      brandingConfigured: true,
    });

    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <SignSettingsReadinessBar readiness={readiness} onJumpToTab={() => {}} />
        </IntlProvider>,
      );

      expect(html).toContain('data-testid="sign-settings-readiness-bar"');
      expect(html).toContain('data-testid="sign-settings-readiness-count"');
      expect(html).toContain('1/5');
      expect(html).toContain('data-testid="sign-settings-readiness-jump-profiles"');
      // Both signature and stamp point to profiles, so profiles jump pill must appear only once.
      expect(html.match(/data-testid="sign-settings-readiness-jump-profiles"/g)?.length).toBe(1);
      expect(html).toContain('data-testid="sign-settings-readiness-jump-deposit"');
      expect(html).toContain('data-testid="sign-settings-readiness-jump-reminders"');
      expect(html).not.toContain('data-testid="sign-settings-readiness-jump-branding"');
      expect(html).toContain('min-h-11');
      expect(html).toContain(COWORKER_ROSTER.gm);
      expect(html).toContain(
        'role="status" aria-live="polite" aria-atomic="true" class="sr-only" data-testid="sign-settings-readiness-live"></div>',
      );
    }
  });

  it('renders complete state and read-only badge accurately', () => {
    const complete = buildSignSettingsReadiness({
      hasPersonalSignature: true,
      activeOrgStampCount: 1,
      brandingConfigured: true,
      hasDepositProfile: true,
      activePlaybookRuleCount: 0,
      reminderSettingsConfigured: true,
      activeWebhookCount: 0,
      activeApiKeyCount: 0,
    });
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <SignSettingsReadinessBar readiness={complete} isReadOnly onJumpToTab={() => {}} />
      </IntlProvider>,
    );
    expect(html).toContain('data-testid="sign-settings-readiness-complete"');
    expect(html).toContain('data-testid="sign-settings-readiness-readonly"');
    expect(html).not.toContain('data-testid="sign-settings-readiness-jumps"');
  });

  it('renders 3 grouped nav sections and all visible tab triggers on SignSettingsPage for owner and enforces viewer RBAC', () => {
    const ownerQc = new QueryClient();
    ownerQc.setQueryData(['org', 'get'], { role: 'owner', slug: 'acme-vn', name: 'Acme VN' });
    ownerQc.setQueryData(['sign', 'ca-settings'], {
      liveCaEnabled: false,
      brokerAvailable: false,
      connections: [],
    } satisfies SignCaSettingsResult);
    ownerQc.setQueryData(['sign', 'member_signature', 'list', 'acme-vn'], {
      items: [
        {
          id: '01900000-0000-7000-8000-000000000099',
          kind: 'signature',
          signatureKind: 'draw',
          signatureTypedText: null,
          signaturePngBase64: 'iVBORw0KGgo=',
          imageSha256: 'deadbeef',
          widthPx: 240,
          heightPx: 80,
          createdAt: '2026-12-15T00:00:00.000Z',
          updatedAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    });

    const ownerHtml = renderToStaticMarkup(
      <QueryClientProvider client={ownerQc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignSettingsPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(ownerHtml).toContain('data-testid="sign-settings-readiness-bar"');
    expect(ownerHtml).toContain('1/5');
    expect(ownerHtml).toContain('data-testid="sign-settings-nav"');
    expect(ownerHtml).toContain('data-testid="sign-settings-nav-group-identity"');
    expect(ownerHtml).toContain('data-testid="sign-settings-nav-group-workflow"');
    expect(ownerHtml).toContain('data-testid="sign-settings-nav-group-compliance"');
    for (const kind of ['branding', 'profiles', 'reminders', 'deposit', 'playbook', 'ca', 'api-keys', 'webhooks']) {
      expect(ownerHtml).toContain(`data-testid="sign-settings-tab-${kind}"`);
    }

    const viewerQc = new QueryClient();
    viewerQc.setQueryData(['org', 'get'], { role: 'viewer', slug: 'acme-vn', name: 'Acme VN' });
    viewerQc.setQueryData(['sign', 'ca-settings'], {
      liveCaEnabled: false,
      brokerAvailable: false,
      connections: [],
    } satisfies SignCaSettingsResult);

    const viewerHtml = renderToStaticMarkup(
      <QueryClientProvider client={viewerQc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignSettingsPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(viewerHtml).toContain('data-testid="sign-settings-readiness-readonly"');
    expect(viewerHtml).not.toContain('data-testid="sign-settings-tab-profiles"');
    expect(viewerHtml).not.toContain('data-testid="sign-settings-tab-deposit"');
    expect(viewerHtml).not.toContain('data-testid="sign-settings-readiness-jump-profiles"');
    expect(viewerHtml).toContain('data-testid="sign-settings-readiness-jump-playbook"');
  });
});
