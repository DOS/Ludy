// SPDX-License-Identifier: AGPL-3.0-only
// SSR and helper tests for eSign Wave 39B / Slice 113 (#12007):
// 1-click Contract Renewal Register CSV (Excel) and Calendar (.ics) export in SignRenewalCalendar.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignObligationRenewalListItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { summarizeRenewalExportScope, toRenewalExportItems } from '../src/lib/sign-renewal-export.ts';

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => h('a', { href: to }, children),
  };
});

vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({ children, 'data-testid': testId }: { children?: ReactNode; 'data-testid'?: string }) =>
      h('button', { type: 'button', 'data-testid': testId }, children),
  };
});

import { SignRenewalCalendar } from '../src/components/sign/sign-renewal-calendar.tsx';

const TODAY = '2026-12-10';
const USER_ID = '01950000-0000-7000-8000-000000000301';
const ORG_ID = '01950000-0000-7000-8000-000000000501';

function envId(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function makeRenewal(
  n: number,
  overrides: {
    title?: string;
    sourceKind?: SignObligationRenewalListItem['envelope']['sourceKind'];
    expiryDate?: string | null;
    renewalNoticeDate?: string | null;
    renewalNoticeDays?: number | null;
  } = {},
): SignObligationRenewalListItem {
  const id = envId(n);
  return {
    envelope: {
      id,
      title: overrides.title ?? `Hợp đồng gia hạn ${String(n)}`,
      status: 'completed',
      routingMode: 'parallel',
      sourceKind: overrides.sourceKind ?? 'standalone',
      sourceId: null,
      sourceFileId: null,
      inspectStatus: 'passed',
      sealStatus: 'sealed',
      certificateCode: null,
      pageCount: 2,
      expiresAt: null,
      sentAt: '2026-01-01T00:00:00Z',
      completedAt: '2026-01-02T00:00:00Z',
      voidedAt: null,
      expiredAt: null,
      version: 1,
      createdBy: USER_ID,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
      signerSummary: {
        total: 1,
        signed: 1,
        declined: 0,
        pending: 0,
        nextSignerName: null,
        nextSignerEmail: null,
      },
    },
    obligation: {
      id: envId(n + 1000),
      orgId: ORG_ID,
      envelopeId: id,
      status: 'confirmed',
      counterpartyName: 'Công ty TNHH Minh An',
      effectiveDate: '2026-01-01',
      expiryDate: overrides.expiryDate === undefined ? '2027-01-15' : overrides.expiryDate,
      renewalNoticeDays: overrides.renewalNoticeDays === undefined ? 30 : overrides.renewalNoticeDays,
      autoRenew: true,
      contractValue: '24000000',
      currency: 'VND',
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: USER_ID,
      confirmedAt: '2026-01-02T00:00:00Z',
      supersededByEnvelopeId: null,
      createdBy: USER_ID,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
    },
    renewalNoticeDate: overrides.renewalNoticeDate === undefined ? '2026-12-16' : overrides.renewalNoticeDate,
    daysUntilNotice: 6,
    daysUntilExpiry: 36,
    pendingObligationCount: 1,
    overdueObligationCount: 0,
    nextObligationDueDate: '2026-12-20',
  };
}

function renderVi(node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale="vi" messages={vi}>
      {node}
    </IntlProvider>,
  );
}

function renderEn(node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale="en" messages={en}>
      {node}
    </IntlProvider>,
  );
}

describe('SignRenewalCalendar CSV & .ics 1-click export (#12007)', () => {
  it('maps SignObligationRenewalListItem and excludes confidential hr_contract and meeting_minutes', () => {
    const renewals = [
      makeRenewal(1, { sourceKind: 'standalone' }),
      makeRenewal(2, { sourceKind: 'hr_contract', title: 'HĐLĐ nhân sự' }),
      makeRenewal(3, { sourceKind: 'meeting_minutes', title: 'Biên bản họp' }),
    ];
    expect(toRenewalExportItems(renewals)).toHaveLength(3);
    const scope = summarizeRenewalExportScope(renewals);
    expect(scope).toEqual({
      exportableCount: 1,
      icsEventCount: 2,
      excludedConfidentialCount: 2,
    });
  });

  it('renders enabled CSV and .ics buttons with 44px tap targets and confidential exclusion notice', () => {
    const html = renderVi(
      <SignRenewalCalendar
        slug="demo"
        todayYmd={TODAY}
        renewals={[
          makeRenewal(10, { sourceKind: 'standalone' }),
          makeRenewal(11, { sourceKind: 'hr_contract' }),
        ]}
      />,
    );

    expect(html).toContain('data-testid="sign-renewal-calendar-export-csv"');
    expect(html).toContain('Xuất CSV (Excel)');
    expect(html).toContain('data-testid="sign-renewal-calendar-export-ics"');
    expect(html).toContain('Tải lịch (.ics)');
    expect(html).toContain('min-h-11');
    expect(html).toContain('data-testid="sign-renewal-calendar-export-confidential-default"');
    expect(html).toContain('data-testid="sign-renewal-calendar-export-confidential-excluded"');
    expect(html).toContain('Đã loại trừ 1 hợp đồng nhân sự hoặc biên bản họp bảo mật khỏi tệp xuất.');
  });

  it('disables CSV and .ics buttons when only confidential envelopes exist', () => {
    const html = renderEn(
      <SignRenewalCalendar
        slug="demo"
        todayYmd={TODAY}
        renewals={[makeRenewal(20, { sourceKind: 'meeting_minutes' })]}
      />,
    );

    expect(html).toContain('Export CSV (Excel)');
    expect(html).toContain('Download calendar (.ics)');
    expect(html).toMatch(/disabled=""[^>]*data-testid="sign-renewal-calendar-export-csv"/);
    expect(html).toMatch(/disabled=""[^>]*data-testid="sign-renewal-calendar-export-ics"/);
    expect(html).toContain('Excluded 1 confidential HR contract or meeting minutes from export.');
  });
});
