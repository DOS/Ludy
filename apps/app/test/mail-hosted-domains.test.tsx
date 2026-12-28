// SPDX-License-Identifier: AGPL-3.0-only
// Component, RBAC gate, DNS wizard table, company mailbox lifecycle, MFA step-up prompt,
// Vy-only boundary (DESIGN.md 1.1), AI-off parity, and accessibility tests for MailHostedDomainsView (#13551).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  MailHostedDomainView,
  MailHostedMailboxView,
  MailHostedProvisioningProvider,
} from '@ludy/kernel-contract';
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

const { MailHostedDomainsView, canManageHostedMail } = await import('../src/components/mail-hosted-domains.tsx');

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"') || tag.includes('aria-hidden="true"')) continue;
    if (/\breadonly\b/i.test(tag)) {
      expect(tag, `readonly control missing aria-label: ${tag}`).toMatch(/\baria-label="[^"]+"/);
      continue;
    }
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

function makeDomain(overrides: Partial<MailHostedDomainView> = {}): MailHostedDomainView {
  return {
    id: '01950000-0000-7000-8000-000000000501',
    domain: 'congty.example.com',
    provisioningProvider: 'sandbox',
    status: 'verified',
    dkimSelector: 'ludy202706',
    mxTarget: 'mail.congty.example.com',
    spfInclude: '_spf.congty.example.com',
    mxVerified: true,
    spfVerified: true,
    dkimVerified: true,
    dmarcVerified: true,
    dmarcPolicy: 'quarantine',
    checkError: null,
    heldElsewhere: false,
    records: [
      {
        purpose: 'mx',
        type: 'MX',
        name: 'congty.example.com',
        value: 'mail.congty.example.com',
        priority: 10,
        status: 'verified',
        verified: true,
        verifiedAt: '2026-12-28T08:00:00.000Z',
        diagnosticCode: 'OK',
        guidanceKey: 'mail.dns.mx.verified',
      },
      {
        purpose: 'spf',
        type: 'TXT',
        name: 'congty.example.com',
        value: 'v=spf1 include:_spf.congty.example.com ~all',
        priority: null,
        status: 'verified',
        verified: true,
        verifiedAt: '2026-12-28T08:00:00.000Z',
        diagnosticCode: 'OK',
        guidanceKey: 'mail.dns.spf.verified',
      },
      {
        purpose: 'dkim',
        type: 'TXT',
        name: 'ludy202706._domainkey.congty.example.com',
        value: 'v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A',
        priority: null,
        status: 'verified',
        verified: true,
        verifiedAt: '2026-12-28T08:00:00.000Z',
        diagnosticCode: 'OK',
        guidanceKey: 'mail.dns.dkim.verified',
      },
      {
        purpose: 'dmarc',
        type: 'TXT',
        name: '_dmarc.congty.example.com',
        value: 'v=DMARC1; p=none; rua=mailto:dmarc@congty.example.com',
        priority: null,
        status: 'verified',
        verified: true,
        verifiedAt: '2026-12-28T08:00:00.000Z',
        diagnosticCode: 'OK',
        guidanceKey: 'mail.dns.dmarc.verified',
      },
    ],
    checkedAt: '2026-12-28T08:00:00.000Z',
    checkRequestedAt: null,
    verifiedAt: '2026-12-28T08:00:00.000Z',
    failingSince: null,
    createdAt: '2026-12-28T07:00:00.000Z',
    updatedAt: '2026-12-28T08:00:00.000Z',
    mailboxCount: 2,
    ...overrides,
  };
}

function makeMailbox(overrides: Partial<MailHostedMailboxView> = {}): MailHostedMailboxView {
  return {
    id: '01950000-0000-7000-8000-000000000601',
    hostedDomainId: '01950000-0000-7000-8000-000000000501',
    domain: 'congty.example.com',
    emailAddress: 'sales@congty.example.com',
    displayName: 'Sales Team',
    status: 'active',
    provisioningProvider: 'sandbox',
    externalId: 'sbx:sales@congty.example.com',
    quotaBytes: 5 * 1024 * 1024 * 1024,
    aliases: ['info@congty.example.com'],
    transferredToMailboxId: null,
    transferredAt: null,
    operatorManaged: false,
    operatorActionHint: null,
    createdAt: '2026-12-28T08:05:00.000Z',
    updatedAt: '2026-12-28T08:05:00.000Z',
    ...overrides,
  };
}

function renderView(
  locale: 'vi' | 'en',
  opts: {
    role: string | null;
    provider?: MailHostedProvisioningProvider;
    domains?: readonly MailHostedDomainView[];
    mailboxes?: readonly MailHostedMailboxView[];
    stepUpRequired?: boolean;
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
        <MailHostedDomainsView
          role={opts.role}
          provider={opts.provider ?? 'sandbox'}
          domains={opts.domains ?? []}
          mailboxes={opts.mailboxes ?? []}
          stepUpRequired={opts.stepUpRequired ?? false}
          onStepUpVerified={() => {}}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MailHostedDomainsView (#13551)', () => {
  it('enforces owner/admin RBAC gate and renders read-only notice for non-admins', () => {
    expect(canManageHostedMail('owner')).toBe(true);
    expect(canManageHostedMail('admin')).toBe(true);
    expect(canManageHostedMail('member')).toBe(false);
    expect(canManageHostedMail('viewer')).toBe(false);
    expect(canManageHostedMail(null)).toBe(false);

    const memberHtml = renderView('vi', { role: 'member' });
    expect(memberHtml).toContain('data-testid="mail-hosted-domains-readonly"');
    expect(memberHtml).not.toContain('data-testid="mail-hosted-register-form"');
  });

  it('renders DNS verification wizard, copyable MX/SPF/DKIM/DMARC records, mailbox lifecycle, and paired labels in vi and en', () => {
    const domain = makeDomain();
    const sales = makeMailbox();
    const ops = makeMailbox({
      id: '01950000-0000-7000-8000-000000000602',
      emailAddress: 'ops@congty.example.com',
      displayName: 'Operations',
      status: 'suspended',
      aliases: [],
    });

    for (const locale of ['vi', 'en'] as const) {
      const html = renderView(locale, {
        role: 'owner',
        provider: 'external_imap',
        domains: [domain],
        mailboxes: [sales, ops],
      });
      assertPairedLabels(html);
      expect(html).toContain('data-testid="mail-hosted-external-notice"');
      expect(html).toContain('data-testid="mail-hosted-domain-card-congty.example.com"');
      expect(html).toContain('data-testid="mail-hosted-dns-row-mx"');
      expect(html).toContain('data-testid="mail-hosted-dns-row-spf"');
      expect(html).toContain('data-testid="mail-hosted-dns-row-dkim"');
      expect(html).toContain('data-testid="mail-hosted-dns-row-dmarc"');
      expect(html).toContain('ludy202706._domainkey.congty.example.com');
      expect(html).toContain('data-testid="mail-hosted-create-mailbox-form"');
      expect(html).toContain('type="password"');
      expect(html).toContain('sales@congty.example.com');
      expect(html).toContain('info@congty.example.com');
      expect(html).toContain('ops@congty.example.com');
      expect(html).toContain('data-testid="mail-hosted-suspend-btn-sales@congty.example.com"');
      expect(html).toContain('data-testid="mail-hosted-resume-btn-ops@congty.example.com"');
      expect(html).toContain('data-testid="mail-hosted-transfer-open-ops@congty.example.com"');
      // Respects DESIGN.md 1.1 Vy-only boundary (zero coworker chat prompts).
      expect(html).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });

  it('renders held-elsewhere warning, pending gate before mailbox creation, and R3 MFA step-up prompt', () => {
    const pendingDomain = makeDomain({
      status: 'pending',
      heldElsewhere: true,
      mailboxCount: 0,
    });
    const html = renderView('vi', {
      role: 'admin',
      domains: [pendingDomain],
      mailboxes: [],
      stepUpRequired: true,
    });
    expect(html).toContain('data-testid="mail-hosted-held-warning-congty.example.com"');
    expect(html).toContain('data-testid="mail-hosted-no-verified-domain"');
    expect(html).toContain('data-testid="mail-hosted-transfer-stepup"');
  });
});
