// SPDX-License-Identifier: AGPL-3.0-only
// Unified Integrations Hub & DOS Claw Connectors bridge tests (#11756).
// Covers catalog categorization, live status aggregation, role checks, and standalone self-host fallback.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  INTEGRATION_CATEGORIES,
  buildNativeIntegrationsCatalog,
  canManageExternalConnectors,
  isExternalConnectorsBridgeActive,
} from '../src/lib/integrations-hub.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  config: {
    modules: ['kernel', 'social', 'email', 'meetings', 'ads', 'finance', 'sign', 'projects'],
    mcpEnabled: true,
    externalAgentEnabled: false,
  } as {
    modules: string[];
    mcpEnabled?: boolean;
    externalAgentEnabled?: boolean;
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, hash, children, ...rest }: { to: string; hash?: string; children?: unknown; [k: string]: unknown }) => {
    const href = `${to}${hash ? `#${hash}` : ''}`;
    return (
      <a href={href} {...rest}>
        {children as never}
      </a>
    );
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/auth.ts')>()),
  getConfig: () => state.config,
  accessToken: async () => 'test-token',
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.config.modules,
  useModulesVersion: () => 0,
}));

const { SettingsIntegrationsHubPage } = await import('../src/routes/settings-integrations.tsx');

const ORG_ID = '11111111-1111-4111-8111-111111111111';

function renderHub(opts: {
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  externalAgentEnabled?: boolean;
  connectors?: Array<{ id: string; slug: string; name: string; category: string; status: 'connected' | 'disconnected' }>;
  locale?: 'vi' | 'en';
}): string {
  state.config = {
    modules: ['kernel', 'social', 'email', 'meetings', 'ads', 'finance', 'sign', 'projects'],
    mcpEnabled: true,
    externalAgentEnabled: opts.externalAgentEnabled ?? false,
  };
  const qc = state.qc;
  qc.clear();
  qc.setQueryData(['org', 'get'], {
    orgId: ORG_ID,
    slug: 'acme',
    name: 'Công ty Mẫu',
    role: opts.role ?? 'owner',
    localizationPack: 'vn',
    countryCode: 'VN',
    baseCurrency: 'VND',
  });
  qc.setQueryData(['channels', 'list'], [
    { id: 'ch-1', provider: 'zalo_oa', status: 'active' },
    { id: 'ch-2', provider: 'facebook_page', status: 'active' },
  ]);
  qc.setQueryData(['email', 'webhooks', 'list'], { items: [{ id: 'wh-1', enabled: true }] });
  qc.setQueryData(['ads', 'accounts'], [{ id: 'ad-1', connectionStatus: 'active' }]);
  qc.setQueryData(['calendar', 'connections'], [{ id: 'cal-1', status: 'active' }]);
  qc.setQueryData(['bankFeeds', 'connections'], [{ id: 'bf-1', status: 'active' }]);
  qc.setQueryData(['org', 'apiKeys', 'list'], { items: [{ id: 'k-1', revokedAt: null }] });
  qc.setQueryData(['mcp', 'grant', 'list'], []);
  qc.setQueryData(['projects', 'github', 'accounts'], {
    brokerConfigured: true,
    appConfigured: false,
    appSlug: null,
    accounts: [
      { id: 'g-1', provider: 'github_app', gitProvider: 'github', displayName: 'acme', status: 'active', orgWide: true, projectCount: 2, hookStanding: null, projectName: null, connectedAt: '2026-12-01T00:00:00Z' },
      { id: 'g-2', provider: 'gitlab_pat', gitProvider: 'gitlab', displayName: '@linh', status: 'expired', orgWide: true, projectCount: 0, hookStanding: 'active', projectName: null, connectedAt: '2026-12-01T00:00:00Z' },
    ],
  });
  if (opts.externalAgentEnabled) {
    qc.setQueryData(['external-connectors', ORG_ID], {
      enabled: true,
      vyActive: true,
      connectors: opts.connectors ?? [
        { id: 'google-workspace', slug: 'google-workspace', name: 'Google Workspace', category: 'productivity', status: 'connected' },
        { id: 'slack', slug: 'slack', name: 'Slack', category: 'communication', status: 'disconnected' },
      ],
    });
  }
  const locale = opts.locale ?? 'vi';
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <SettingsIntegrationsHubPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Integrations Hub catalog helpers (#11756)', () => {
  it('covers all 7 categories and resolves connected, disconnected, configure, unknown, and module_off states', () => {
    const items = buildNativeIntegrationsCatalog({
      modules: ['kernel', 'social', 'finance', 'meetings', 'projects'],
      mcpEnabled: true,
      counts: {
        messagingChannels: 2,
        calendars: 1,
        bankFeeds: 1,
        einvoice: 0,
        gitGithub: 1,
        gitGitlab: 0,
      },
    });

    const categoriesPresent = new Set(items.map((item) => item.category));
    for (const cat of INTEGRATION_CATEGORIES) {
      expect(categoriesPresent.has(cat)).toBe(true);
    }

    expect(items.find((i) => i.id === 'messaging-channels')).toMatchObject({ status: 'connected', connectedCount: 2 });
    expect(items.find((i) => i.id === 'ads-accounts')).toMatchObject({ status: 'module_off' });
    expect(items.find((i) => i.id === 'einvoice')).toMatchObject({ status: 'disconnected', connectedCount: 0 });
    expect(items.find((i) => i.id === 'misa-amis')).toMatchObject({ status: 'unknown' });
    expect(items.find((i) => i.id === 'git-github')).toMatchObject({ status: 'connected', connectedCount: 1, gitProvider: 'github' });
    expect(items.find((i) => i.id === 'git-gitlab')).toMatchObject({ status: 'disconnected', connectedCount: 0 });
    expect(items.find((i) => i.id === 'git-bitbucket')).toMatchObject({ status: 'unknown', to: '/$slug/settings/integrations' });
    expect(items.find((i) => i.id === 'ai-coworkers')).toMatchObject({ status: 'configure' });
  });

  it('omits VN-only finance items on global pack and remote-mcp when mcpEnabled is false', () => {
    const items = buildNativeIntegrationsCatalog({
      modules: ['kernel', 'finance'],
      mcpEnabled: false,
      isGlobalPack: true,
      counts: {},
    });
    expect(items.some((i) => i.id === 'einvoice')).toBe(false);
    expect(items.some((i) => i.id === 'misa-amis')).toBe(false);
    expect(items.some((i) => i.id === 'remote-mcp')).toBe(false);
  });

  it('enforces owner/admin role and self-host bridge gating', () => {
    expect(canManageExternalConnectors('owner')).toBe(true);
    expect(canManageExternalConnectors('admin')).toBe(true);
    expect(canManageExternalConnectors('member')).toBe(false);
    expect(canManageExternalConnectors('viewer')).toBe(false);
    expect(canManageExternalConnectors(undefined)).toBe(false);

    expect(isExternalConnectorsBridgeActive(true)).toBe(true);
    expect(isExternalConnectorsBridgeActive(false)).toBe(false);
    expect(isExternalConnectorsBridgeActive(undefined)).toBe(false);
  });
});

describe('SettingsIntegrationsHubPage rendering (#11756)', () => {
  beforeEach(() => {
    state.qc?.clear();
  });

  it('renders native integrations and hides DOS Claw Connectors in standalone self-host mode', () => {
    const html = renderHub({ role: 'owner', externalAgentEnabled: false });
    expect(html).toContain('Trung tâm tích hợp');
    expect(html).toContain('data-testid="integration-card-messaging-channels"');
    expect(html).toContain('data-testid="integration-card-bank-feeds"');
    expect(html).not.toContain('data-testid="dos-claw-connectors-section"');
  });

  it('shows live Git provider status and manages accounts on this screen, for admins only (#14106)', () => {
    const card = (html: string, id: string) => html.split(`data-testid="integration-card-${id}"`)[1]?.split('data-testid="integration-card-')[0] ?? '';
    const owner = renderHub({ role: 'owner' });
    expect(card(owner, 'git-github')).toContain('Đã kết nối (1)');
    expect(card(owner, 'git-github')).toContain('data-testid="integration-manage-git-github"');
    // An expired account is not counted as connected.
    expect(card(owner, 'git-gitlab')).toContain('Chưa kết nối');
    expect(card(owner, 'git-bitbucket')).toContain('Chưa kết nối');
    const member = renderHub({ role: 'member' });
    expect(member).toContain('data-testid="integration-card-git-github"');
    expect(member).not.toContain('data-testid="integration-manage-git-github"');
  });

  it('renders DOS Claw Connectors bridge for org owners when Agent Gateway is configured', () => {
    const html = renderHub({ role: 'owner', externalAgentEnabled: true });
    expect(html).toContain('data-testid="dos-claw-connectors-section"');
    expect(html).toContain('Google Workspace');
    expect(html).toContain('Slack');
  });

  it('shows admin-only notice for non-admin members on DOS Claw Connectors bridge', () => {
    const html = renderHub({ role: 'member', externalAgentEnabled: true });
    expect(html).toContain('data-testid="dos-claw-connectors-section"');
    expect(html).toContain('Chỉ Chủ sở hữu hoặc Quản trị viên');
    expect(html).not.toContain('data-testid="dos-claw-connector-slack"');
  });
});
