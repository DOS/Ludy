// SPDX-License-Identifier: AGPL-3.0-only
// CRM link dialog match rows (#13960): label companies listed through an employee and never show an empty email line.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { zMailCrossAppCrmMatchesResult, type MailCrossAppCrmMatchesResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('../src/lib/root-assignee.ts', () => ({ useRootAssigneeLabel: () => 'Chủ công ty' }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params }: { children?: ReactNode; to: string; params: Record<string, string> }) =>
    createElement('a', { href: to.replace('$slug', params.slug ?? '').replace('$id', params.id ?? '') }, children),
}));

const { MailLinkCrmMatchesList } = await import('../src/components/mail/mail-cross-app-dialogs.tsx');

const EMPLOYEE_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_ID = '22222222-2222-4222-8222-222222222222';
const EMPTY_EMAIL_ID = '33333333-3333-4333-8333-333333333333';
const COMPANY_WITH_EMAIL_ID = '44444444-4444-4444-8444-444444444444';
const THREAD_ID = '55555555-5555-4555-8555-555555555555';

function render(node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="vi" messages={catalog('vi')}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('CRM link dialog match list (#13960)', () => {
  it('labels companies listed through matched employees and omits empty email lines', () => {
    const matches: MailCrossAppCrmMatchesResult['matches'] = [
      {
        partyId: EMPLOYEE_ID,
        name: 'Chi Hoa',
        kind: 'person',
        email: 'hoa@anphat.test',
        openDeals: [],
      },
      {
        partyId: COMPANY_ID,
        name: 'An Phat JSC',
        kind: 'organization',
        email: '',
        matchedViaContactNames: ['Anh Binh', 'Chi Hoa'],
        openDeals: [],
      },
      {
        partyId: COMPANY_WITH_EMAIL_ID,
        name: 'Beta Co',
        kind: 'organization',
        email: 'contact@beta.test',
        matchedViaContactNames: ['Chi Hoa'],
        openDeals: [],
      },
      {
        partyId: EMPTY_EMAIL_ID,
        name: 'Khach Khong Email',
        kind: 'person',
        email: '   ',
        openDeals: [],
      },
    ];

    expect(
      zMailCrossAppCrmMatchesResult.parse({
        threadId: THREAD_ID,
        crmEnabled: true,
        matches,
        existingLinks: [],
      }).matches,
    ).toHaveLength(4);

    const html = render(
      <MailLinkCrmMatchesList
        matches={matches}
        existingLinkKeys={new Set()}
        linkPending={false}
        pendingTargetKey={null}
        onLink={() => undefined}
      />,
    );

    expect(html).toContain('hoa@anphat.test');
    expect(html).not.toContain(`mail-link-crm-party-via-${EMPLOYEE_ID}`);
    expect(html).toContain(`data-testid="mail-link-crm-party-via-${COMPANY_ID}"`);
    expect(html).toContain('Công ty của Anh Binh, Chi Hoa');
    expect(html).toContain(`data-testid="mail-link-crm-party-via-${COMPANY_WITH_EMAIL_ID}"`);
    expect(html).toContain('Công ty của Chi Hoa');
    expect(html).toContain('contact@beta.test');
    expect(html).not.toContain('<div class="truncate text-muted-foreground"></div>');
    expect(html).not.toContain('<div class="truncate text-muted-foreground">   </div>');
  });
});
