// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 29 Package B (#8400 Items 1 & 5):
//   - Item 1: unconfirmed VietQR deposit rows (signerNoticeAt null) carry the calm
//     accounting-reconciliation micro-label ("Chờ đối chiếu Kế toán" / "Awaiting accounting match"),
//     while signer-reported deposits keep the awaiting-check badge and hint without duplicating it.
//   - Item 5: visible-period deterministic plan is explicitly labeled as visible-period scoped,
//     while the optional metered coworker brief is explicitly labeled as org-wide using
//     COWORKER_ROSTER.gm ({name} placeholder, never hardcoded).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import { COWORKER_ROSTER, type SignRadarDepositItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { buildRenewalCalendar } from '../src/lib/sign-renewal-calendar.ts';

vitest.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => h('a', { href: to }, children),
  };
});

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vitest.fn(),
  apiErrorFromResponse: vitest.fn(),
  retryWhileBusy: vitest.fn(),
  getCurrentOrg: () => 'demo',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  return {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
  };
});

vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({ children, 'data-testid': testId }: { children?: ReactNode; 'data-testid'?: string }) =>
      h('button', { type: 'button', 'data-testid': testId }, children),
  };
});

import { SignRenewalCalendar, type SignRenewalCalendarVy } from '../src/components/sign/sign-renewal-calendar.tsx';

const TODAY = '2026-12-10';
const ENV_UNCONFIRMED = '01950000-0000-7000-8000-000000008401';
const ENV_REPORTED = '01950000-0000-7000-8000-000000008402';

function makeDeposit(
  overrides: Partial<SignRadarDepositItem> & { envelopeId: string; memoToken: string },
): SignRadarDepositItem {
  return {
    title: 'Hợp đồng cung cấp dịch vụ',
    amount: '5000000',
    currency: 'VND',
    dueDays: 7,
    dueDate: '2026-12-18',
    daysUntilDue: 8,
    completedAt: '2026-12-08T08:00:00.000Z',
    signerNoticeAt: null,
    financeBankAccount: null,
    signerName: 'Trần Thị Bình',
    ...overrides,
  };
}

function renderLocale(node: ReactNode, locale: 'vi' | 'en'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('eSign #8400 renewal calendar deposit fidelity & scope clarity', () => {
  it('flags unconfirmed VietQR deposits with awaitingAccountingMatch and excludes signer-reported deposits', () => {
    const unconfirmed = makeDeposit({
      envelopeId: ENV_UNCONFIRMED,
      memoToken: 'DEP-OPEN01',
      signerNoticeAt: null,
    });
    const reported = makeDeposit({
      envelopeId: ENV_REPORTED,
      memoToken: 'DEP-SENT02',
      signerNoticeAt: '2026-12-10T09:00:00.000Z',
    });

    const calendar = buildRenewalCalendar({
      deposits: [unconfirmed, reported],
      todayYmd: TODAY,
      mode: 'month',
    });

    const rows = calendar.groups[0]?.rows ?? [];
    const unconfirmedRow = rows.find((row) => row.id === `deposit:${ENV_UNCONFIRMED}:DEP-OPEN01`);
    const reportedRow = rows.find((row) => row.id === `deposit:${ENV_REPORTED}:DEP-SENT02`);

    expect(unconfirmedRow?.awaitingCheck).toBe(false);
    expect(unconfirmedRow?.awaitingAccountingMatch).toBe(true);
    expect(reportedRow?.awaitingCheck).toBe(true);
    expect(reportedRow?.awaitingAccountingMatch).toBe(false);

    // Reported deposit stays out of dueTotals; unconfirmed deposit stays in dueTotals.
    expect(calendar.groups[0]?.dueTotals).toEqual([{ currency: 'VND', total: '5000000' }]);
    expect(calendar.groups[0]?.awaitingCheckTotals).toEqual([{ currency: 'VND', total: '5000000' }]);
  });

  it('renders the accounting-match micro-label on unconfirmed deposits in VI and EN', () => {
    const deposits = [
      makeDeposit({ envelopeId: ENV_UNCONFIRMED, memoToken: 'DEP-OPEN01', signerNoticeAt: null }),
      makeDeposit({
        envelopeId: ENV_REPORTED,
        memoToken: 'DEP-SENT02',
        signerNoticeAt: '2026-12-10T09:00:00.000Z',
      }),
    ];

    const htmlVi = renderLocale(<SignRenewalCalendar todayYmd={TODAY} deposits={deposits} />, 'vi');
    expect(htmlVi).toContain(`data-testid="sign-renewal-calendar-accounting-match-deposit:${ENV_UNCONFIRMED}:DEP-OPEN01"`);
    expect(htmlVi).toContain('Chờ đối chiếu Kế toán');
    expect(htmlVi).not.toContain(`data-testid="sign-renewal-calendar-accounting-match-deposit:${ENV_REPORTED}:DEP-SENT02"`);

    const htmlEn = renderLocale(<SignRenewalCalendar todayYmd={TODAY} deposits={deposits} />, 'en');
    expect(htmlEn).toContain(`data-testid="sign-renewal-calendar-accounting-match-deposit:${ENV_UNCONFIRMED}:DEP-OPEN01"`);
    expect(htmlEn).toContain('Awaiting accounting match');
    expect(htmlEn).not.toContain(`data-testid="sign-renewal-calendar-accounting-match-deposit:${ENV_REPORTED}:DEP-SENT02"`);
  });

  it('clearly distinguishes the visible-period plan from the org-wide coworker brief using COWORKER_ROSTER.gm', () => {
    const vyProps: SignRenewalCalendarVy = {
      aiStatus: 'ready',
      pending: false,
      onRequest: () => {},
      result: {
        ai: 'used',
        source: 'ai',
        tainted: true,
        proposedByAi: true,
        lines: ['Org-wide summary line.'],
        language: 'vi',
      },
    };
    const deposits = [makeDeposit({ envelopeId: ENV_UNCONFIRMED, memoToken: 'DEP-OPEN01' })];

    const htmlVi = renderLocale(<SignRenewalCalendar todayYmd={TODAY} deposits={deposits} vy={vyProps} />, 'vi');
    expect(htmlVi).toContain('data-testid="sign-renewal-calendar-plan-scope"');
    expect(htmlVi).toContain('Kế hoạch kỳ đang xem');
    expect(htmlVi).toContain('Sao chép kế hoạch kỳ đang xem');
    expect(htmlVi).toContain('data-testid="sign-renewal-calendar-vy-scope-badge"');
    expect(htmlVi).toContain('Toàn tổ chức');
    expect(htmlVi).toContain(`Tóm tắt toàn tổ chức của ${COWORKER_ROSTER.gm}`);

    const htmlEn = renderLocale(<SignRenewalCalendar todayYmd={TODAY} deposits={deposits} vy={vyProps} />, 'en');
    expect(htmlEn).toContain('Visible-period plan');
    expect(htmlEn).toContain('Copy visible-period plan');
    expect(htmlEn).toContain('Org-wide');
    expect(htmlEn).toContain(`${COWORKER_ROSTER.gm}&#x27;s org-wide brief`);

    // Ensure i18n messages use {name} placeholder rather than hardcoded "Vy".
    expect(vi.sign.renewalCalendar.vyButton).toContain('{name}');
    expect(en.sign.renewalCalendar.vyButton).toContain('{name}');
    expect(vi.sign.renewalCalendar.vyResultTitle).toContain('{name}');
    expect(en.sign.renewalCalendar.vyResultTitle).toContain('{name}');
    expect(vi.sign.renewalCalendar.vyScopeNote).toContain('{name}');
    expect(en.sign.renewalCalendar.vyScopeNote).toContain('{name}');
    expect(vi.sign.renewalCalendar.copyVySuccess).toContain('{name}');
    expect(en.sign.renewalCalendar.copyVySuccess).toContain('{name}');
  });
});
