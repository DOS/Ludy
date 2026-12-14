// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #8293: grant-to-coworker attribution on Engage approval cards, OAuth consent, and Connected AI apps.
// Verifies:
//   1. EngageProposalCard renders <CoworkerAttribution> with the org's current renamed name for Dy/Uy when
//      requestedByMcp.coworker is set, and keeps the external-app warning when coworker is null/absent.
//   2. Renaming the org's sales (Dy) or marketing (Uy) agent reflects immediately on existing proposals.
//   3. EngageProposalHiddenCard stays strictly kind-agnostic & payload-free per L4 (#4160).
//   4. OauthConsentPage and OrgMcpGrants show the coworker selector only to owners/admins on company grants.
//   5. vi.ts and en.ts keep key parity and never refer to app coworkers as "trợ lý".
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngageProposalView, McpGrantView } from '@ludy/kernel-contract';
import type { EngageProposalClient } from '../src/components/engage-proposal-card.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import type { ConsentDetails } from '../src/lib/oauth-consent.ts';

const harness = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  harness.queryClient = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: harness.queryClient,
    apiFetch: vi.fn(),
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: unknown }) => children }));

const { EngageProposalCard, EngageProposalHiddenCard } = await import('../src/components/engage-proposal-card.tsx');
const { ProposalBadges } = await import('../src/components/proposal-badges.tsx');
const { OauthConsentPage } = await import('../src/routes/oauth-consent.tsx');
const { OrgMcpGrants } = await import('../src/components/org-mcp-grants.tsx');

const engageSample: EngageProposalView = {
  command: 'kernel.conversation.reply_approved',
  about: [
    { label: 'channel', value: 'facebook_page: Tiệm Bánh Hoa Mai' },
    { label: 'contact', value: 'Nguyễn Thị Khách' },
    { label: 'customerMessage', value: 'Bánh này giao trong ngày không shop?' },
  ],
  fields: [
    { key: 'conversationId', value: 'c-8293', long: false },
    { key: 'body', value: 'Dạ giao trong ngày nội thành ạ.', long: true },
  ],
};

function seedCoworkerRename(renames: { sales?: string; marketing?: string }) {
  harness.queryClient.setQueryData(
    ['chart', 'templates'],
    [
      { key: 'crm.sales', module: 'crm' },
      { key: 'social.marketing', module: 'social' },
    ],
  );
  harness.queryClient.setQueryData(['chart', 'get'], {
    agents: [
      ...(renames.sales ? [{ templateKey: 'crm.sales', displayName: renames.sales, status: 'active' }] : []),
      ...(renames.marketing ? [{ templateKey: 'social.marketing', displayName: renames.marketing, status: 'active' }] : []),
    ],
  });
}

function renderCard(
  locale: 'vi' | 'en',
  client: EngageProposalClient | null,
  status = 'pending',
): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={harness.queryClient}>
      <I18nProvider>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <EngageProposalCard engage={engageSample} kind="kernel.conversation_reply" status={status} client={client} slug="hoa-mai" />
        </IntlProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('EngageProposalCard grant-to-coworker attribution (#8293)', () => {
  beforeEach(() => harness.queryClient.clear());

  it('shows CoworkerAttribution with the org’s default Dy/Uy name when coworker is linked, without the external-app warning', () => {
    const salesVi = renderCard('vi', { client: 'DOS Claw', host: 'work.dos.ai', coworker: 'sales' });
    expect(salesVi).toContain('data-testid="coworker-attribution"');
    expect(salesVi).toContain('Dy');
    expect(salesVi).toContain(viMessages.proposalSurface.roles.sales);
    expect(salesVi).toContain(viMessages.inboxDetail.engageCoworkerBadge);
    expect(salesVi).toContain('DOS Claw');
    expect(salesVi).toContain('work.dos.ai');
    expect(salesVi).not.toContain(viMessages.inboxDetail.engageBadge);
    expect(salesVi).not.toContain(viMessages.inboxDetail.engageTainted);
    expect(salesVi).not.toMatch(/trợ lý/i);

    const marketingEn = renderCard('en', { client: 'DOS Claw', host: 'work.dos.ai', coworker: 'marketing' });
    expect(marketingEn).toContain('data-testid="coworker-attribution"');
    expect(marketingEn).toContain('Uy');
    expect(marketingEn).toContain(en.proposalSurface.roles.marketing);
    expect(marketingEn).toContain(en.inboxDetail.engageCoworkerBadge);
    expect(marketingEn).not.toContain(en.inboxDetail.engageBadge);
    expect(marketingEn).not.toContain(en.inboxDetail.engageTainted);
  });

  it('reflects an org rename of Dy or Uy immediately on existing proposals', () => {
    seedCoworkerRename({ sales: 'Minh Bán Hàng', marketing: 'Lan Tiếp Thị' });
    const renamedSales = renderCard('vi', { client: 'DOS Claw', host: 'work.dos.ai', coworker: 'sales' });
    expect(renamedSales).toContain('Minh Bán Hàng');
    expect(renamedSales).toContain(viMessages.proposalSurface.roles.sales);
    expect(renamedSales).not.toContain('>Dy<');

    const renamedMarketing = renderCard('vi', { client: 'DOS Claw', host: 'work.dos.ai', coworker: 'marketing' });
    expect(renamedMarketing).toContain('Lan Tiếp Thị');
    expect(renamedMarketing).toContain(viMessages.proposalSurface.roles.marketing);
    expect(renamedMarketing).not.toContain('>Uy<');
  });

  it('keeps the external-app warning whenever coworker is null or absent, even if the app named itself Dy', () => {
    const unlinkedClients: readonly EngageProposalClient[] = [
      { client: 'Dy', host: 'spoof.example.com', coworker: null },
      { client: 'Dy', host: 'spoof.example.com' },
    ];
    for (const client of unlinkedClients) {
      const viHtml = renderCard('vi', client);
      expect(viHtml).toContain(viMessages.inboxDetail.engageBadge);
      expect(viHtml).toContain(viMessages.inboxDetail.engageTainted);
      expect(viHtml).not.toContain('data-testid="coworker-attribution"');

      const enHtml = renderCard('en', client);
      expect(enHtml).toContain(en.inboxDetail.engageBadge);
      expect(enHtml).toContain(en.inboxDetail.engageTainted);
      expect(enHtml).not.toContain('data-testid="coworker-attribution"');
    }
  });

  it('keeps EngageProposalHiddenCard strictly kind-agnostic and payload-free (L4 #4160)', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={harness.queryClient}>
        <I18nProvider>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <EngageProposalHiddenCard status="pending" client={{ client: 'DOS Claw', host: 'work.dos.ai', coworker: 'sales' }} />
          </IntlProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="engage-change-hidden"');
    expect(html).toContain(viMessages.inboxDetail.engageDetailsHidden);
    expect(html).not.toContain('data-testid="coworker-attribution"');
    expect(html).not.toContain('Nguyễn Thị Khách');
    expect(html).not.toContain('Gửi câu trả lời');
  });

  it('shows the org coworker name in ProposalBadges when linked, and keeps the external-app badge when unlinked', () => {
    seedCoworkerRename({ sales: 'Minh Bán Hàng' });
    const baseItem = {
      kind: 'kernel.conversation_reply',
      direction: null,
      duplicateOf: null,
      signatureStatus: null,
      failedChecks: 0,
      warnChecks: 0,
      requestedByAgent: null,
      extracted: false,
      voided: false,
    };
    setActiveLocale('vi');
    const linkedHtml = renderToStaticMarkup(
      <QueryClientProvider client={harness.queryClient}>
        <I18nProvider>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProposalBadges item={{ ...baseItem, requestedByMcp: { client: 'DOS Claw', host: 'work.dos.ai', coworker: 'sales' } }} />
          </IntlProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(linkedHtml).toContain('data-testid="proposal-badge-mcp-coworker"');
    expect(linkedHtml).toContain('Minh Bán Hàng');
    expect(linkedHtml).not.toContain('tự khai');

    const unlinkedHtml = renderToStaticMarkup(
      <QueryClientProvider client={harness.queryClient}>
        <I18nProvider>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProposalBadges item={{ ...baseItem, requestedByMcp: { client: 'Dy', host: 'spoof.example.com' } }} />
          </IntlProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(unlinkedHtml).not.toContain('data-testid="proposal-badge-mcp-coworker"');
    expect(unlinkedHtml).toContain('tự khai');
  });
});

describe('OauthConsentPage and OrgMcpGrants coworker binding (#8293)', () => {
  beforeEach(() => harness.queryClient.clear());

  it('offers the coworker selector on OauthConsentPage only to owners/admins with the org’s current names, never to members', () => {
    const uid = 'au3opBAruRuEEW2q_13PDiBqNCa2bR1Yx5941fUcreG';
    const makeDetails = (role: string): ConsentDetails => ({
      client: { id: 'c1', name: 'DOS Claw', logoUri: null, redirectHost: 'work.dos.ai', selfDeclared: true },
      scopes: ['ludy.read', 'ludy.engage.write'],
      expiresInDays: 89,
      orgs: [
        {
          orgId: '00000000-0000-4000-8000-000000000001',
          slug: 'hoa-mai',
          name: 'Tiệm Bánh Hoa Mai',
          role,
          memberGrants: true,
          ...(role === 'owner' || role === 'admin'
            ? { coworkers: { gm: 'Vy', finance: 'Ly', sales: 'Minh Bán Hàng', marketing: 'Lan Tiếp Thị' } }
            : {}),
        },
      ],
    });
    const renderConsent = (role: string, locale: 'vi' | 'en' = 'vi') => {
      harness.queryClient.setQueryData(['oauth-interaction', uid], makeDetails(role));
      return renderToStaticMarkup(
        <QueryClientProvider client={harness.queryClient}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            <OauthConsentPage uid={uid} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    };

    const ownerHtml = renderConsent('owner', 'vi');
    expect(ownerHtml).toContain('data-testid="oauth-consent-coworker"');
    expect(ownerHtml).toContain('Minh Bán Hàng');
    expect(ownerHtml).toContain('Lan Tiếp Thị');
    expect(ownerHtml).toContain(viMessages.oauthConsent.coworkerNone);
    expect(ownerHtml).not.toMatch(/trợ lý/i);

    const memberHtml = renderConsent('member', 'vi');
    expect(memberHtml).not.toContain('data-testid="oauth-consent-coworker"');
  });

  it('shows the coworker selector and renamed badge in OrgMcpGrants only on company grants for owners/admins', () => {
    seedCoworkerRename({ sales: 'Minh Bán Hàng' });
    const companyGrant: McpGrantView = {
      id: 'g-company',
      userId: 'u-1',
      clientId: 'c-1',
      clientName: 'DOS Claw',
      clientHost: 'work.dos.ai',
      scopes: ['ludy.read', 'ludy.engage.write'],
      createdAt: '2026-11-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      lastUsedAt: null,
      revokedAt: null,
      kind: 'company',
      mine: true,
      coworker: 'sales',
    };
    const memberGrant: McpGrantView = { ...companyGrant, id: 'g-member', kind: 'member', scopes: ['ludy.read'], coworker: null };
    const members = [{ userId: 'u-1', displayName: 'Chủ shop', email: 'owner@example.test' }];

    const renderGrants = (role: string, grants: McpGrantView[]) => {
      harness.queryClient.setQueryData(['mcp', 'grant', 'list'], grants);
      harness.queryClient.setQueryData(['mcp', 'memberGrants', 'get'], { enabled: true });
      harness.queryClient.setQueryData(['mcp', 'wake', 'get'], []);
      return renderToStaticMarkup(
        <QueryClientProvider client={harness.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <OrgMcpGrants members={members} viewerRole={role} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    };

    const ownerHtml = renderGrants('owner', [companyGrant]);
    expect(ownerHtml).toContain('data-testid="org-mcp-grant-coworker-badge"');
    expect(ownerHtml).toContain('Minh Bán Hàng');
    expect(ownerHtml).toContain('data-testid="org-mcp-grant-coworker-select"');

    // Member grant never shows coworker selector even to an owner.
    const ownerMemberGrantHtml = renderGrants('owner', [memberGrant]);
    expect(ownerMemberGrantHtml).not.toContain('data-testid="org-mcp-grant-coworker-select"');
    expect(ownerMemberGrantHtml).not.toContain('data-testid="org-mcp-grant-coworker-badge"');

    // Regular member never sees coworker selector.
    const memberRoleHtml = renderGrants('member', [memberGrant]);
    expect(memberRoleHtml).not.toContain('data-testid="org-mcp-grant-coworker-select"');
  });

  it('keeps vi and en i18n keys aligned for all new coworker attribution strings', () => {
    const keys = (o: object, prefix = ''): string[] =>
      Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' && v ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`]));
    expect(keys(viMessages.oauthConsent).sort()).toEqual(keys(en.oauthConsent).sort());
    expect(keys(viMessages.orgMcpGrants).sort()).toEqual(keys(en.orgMcpGrants).sort());
    expect(viMessages.inboxDetail.engageCoworkerBadge).toBeTruthy();
    expect(en.inboxDetail.engageCoworkerBadge).toBeTruthy();
    expect(viMessages.inboxDetail.engageCoworkerTainted).not.toMatch(/trợ lý/i);
    expect(viMessages.oauthConsent.coworkerHint).not.toMatch(/trợ lý/i);
    // Shared coworker attribution text is status-independent (no pending-only claims when shown on executed proposals, #8725).
    expect(en.inboxDetail.engageCoworkerTainted).not.toMatch(/not acted|before approving/i);
    expect(viMessages.inboxDetail.engageCoworkerTainted).not.toMatch(/chưa thực hiện|trước khi duyệt/i);

    for (const locale of ['en', 'vi'] as const) {
      setActiveLocale(locale);
      const executedHtml = renderToStaticMarkup(
        <QueryClientProvider client={harness.queryClient}>
          <I18nProvider>
            <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
              <EngageProposalCard
                kind="kernel.conversation_reply"
                engage={engageSample}
                status="executed"
                client={{ client: 'DOS Claw', host: 'work.dos.ai', coworker: 'sales' }}
                slug="hoa-mai"
              />
            </IntlProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      const msgs = locale === 'en' ? en.inboxDetail : viMessages.inboxDetail;
      expect(executedHtml).toContain(msgs.engageDone);
      expect(executedHtml).toContain(msgs.engageCoworkerTainted);
      expect(executedHtml).not.toMatch(/not acted on it yet|chưa thực hiện điều gì/i);
    }
  });
});
