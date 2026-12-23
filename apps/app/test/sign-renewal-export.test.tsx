// SPDX-License-Identifier: AGPL-3.0-only
// SSR, real-output, and DOM-download tests for eSign Wave 39B / Slice 113 (#12007):
// 1-click Contract Renewal Register CSV (Excel) and Calendar (.ics) export in SignRenewalCalendar.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignObligationRenewalListItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import {
  RENEWAL_EXPORT_UTF8_BOM,
  buildAppRenewalCalendarIcs,
  buildAppRenewalRegisterCsv,
  downloadRenewalCalendarIcs,
  downloadRenewalRegisterCsv,
  summarizeRenewalExportScope,
  toRenewalExportItems,
} from '../src/lib/sign-renewal-export.ts';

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
    counterpartyName?: string | null;
    sourceKind?: SignObligationRenewalListItem['envelope']['sourceKind'];
    expiryDate?: string | null;
    renewalNoticeDate?: string | null;
    renewalNoticeDays?: number | null;
    contractValue?: string | null;
    currency?: string;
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
        waitingForMe: false,
      },
    },
    obligation: {
      id: envId(n + 1000),
      orgId: ORG_ID,
      envelopeId: id,
      status: 'confirmed',
      counterpartyName: overrides.counterpartyName === undefined ? 'Công ty TNHH Minh An' : overrides.counterpartyName,
      effectiveDate: '2026-01-01',
      expiryDate: overrides.expiryDate === undefined ? '2027-01-15' : overrides.expiryDate,
      renewalNoticeDays: overrides.renewalNoticeDays === undefined ? 30 : overrides.renewalNoticeDays,
      autoRenew: true,
      contractValue: overrides.contractValue === undefined ? '24000000' : overrides.contractValue,
      currency: overrides.currency ?? 'VND',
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
    const scope = summarizeRenewalExportScope(renewals, TODAY);
    expect(scope).toEqual({
      exportableCount: 1,
      icsEventCount: 2,
      excludedConfidentialCount: 2,
    });
  });

  it('produces formula-safe UTF-8 BOM CSV with VND/USD decimals and excludes confidential titles', () => {
    const csv = buildAppRenewalRegisterCsv(
      [
        makeRenewal(101, {
          title: '=CMD("calc")',
          counterpartyName: 'Công ty A, "Miền Nam"',
          contractValue: '24000000.00',
          currency: 'VND',
        }),
        makeRenewal(102, {
          title: '  +SUM(A1:A2)',
          counterpartyName: 'Global Partner',
          contractValue: '1250.5',
          currency: 'USD',
        }),
        makeRenewal(103, {
          sourceKind: 'hr_contract',
          title: 'Hợp đồng lao động bí mật',
        }),
        makeRenewal(104, {
          sourceKind: 'meeting_minutes',
          title: 'Biên bản họp kín HĐQT',
        }),
      ],
      { locale: 'vi' },
    );

    expect(csv.startsWith(RENEWAL_EXPORT_UTF8_BOM)).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).not.toContain('Hợp đồng lao động bí mật');
    expect(csv).not.toContain('Biên bản họp kín HĐQT');
    expect(csv).toContain(`"'=CMD(""calc"")"`);
    expect(csv).toContain('"Công ty A, ""Miền Nam"""');
    expect(csv).toContain(',24000000,VND,');
    expect(csv).toContain("'+SUM(A1:A2)");
    expect(csv).toContain(',1250.50,USD,');
  });

  it('produces RFC 5545 .ics with CRLF, 75-octet UTF-8 folding, escaping, past-event filtering, and urgent alarms', () => {
    const longTitle = `Hợp đồng dịch vụ; Quận 1, TP.HCM ${'gia hạn bảo trì định kỳ '.repeat(4)}`;
    const ics = buildAppRenewalCalendarIcs(
      [
        makeRenewal(201, {
          title: longTitle,
          renewalNoticeDate: '2026-12-13',
          renewalNoticeDays: 30,
          expiryDate: '2027-01-15',
        }),
        makeRenewal(202, {
          title: 'Hợp đồng đã hết hạn năm ngoái',
          renewalNoticeDate: '2025-11-01',
          renewalNoticeDays: 30,
          expiryDate: '2025-12-01',
        }),
        makeRenewal(203, {
          sourceKind: 'hr_contract',
          title: 'Hợp đồng lao động mật',
        }),
      ],
      {
        locale: 'vi',
        todayYmd: TODAY,
        now: new Date('2026-12-10T09:00:00Z'),
      },
    );

    expect(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(ics.replace(/\r\n/g, '')).not.toContain('\n');

    const encoder = new TextEncoder();
    for (const line of ics.slice(0, -2).split('\r\n')) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
    }

    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).not.toContain('Hợp đồng đã hết hạn năm ngoái');
    expect(unfolded).not.toContain('Hợp đồng lao động mật');
    expect(unfolded).toContain('Hợp đồng dịch vụ\\; Quận 1\\, TP.HCM');
    // Notice is 3 days after TODAY (2026-12-10 -> 2026-12-13), so trigger is future UTC (now + 15m); expiry (>7d) keeps -P7D.
    expect(unfolded).toContain('TRIGGER;VALUE=DATE-TIME:20261210T091500Z');
    expect(unfolded).toContain('TRIGGER:-P7D');
  });

  it('triggers browser file downloads via stubbed DOM for CSV and .ics', () => {
    const clicked: Array<{ download: string; href: string }> = [];
    const revoked: string[] = [];
    const fakeAnchor = {
      href: '',
      download: '',
      rel: '',
      style: { display: '' },
      click() {
        clicked.push({ download: this.download, href: this.href });
      },
    };
    const fakeDocument = {
      createElement: () => fakeAnchor,
      body: {
        appendChild: () => {},
        removeChild: () => {},
      },
    };
    const origDocument = globalThis.document;
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;

    Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true });
    URL.createObjectURL = () => 'blob:ludy-test-download';
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };

    try {
      const sample = [makeRenewal(301)];
      const csvRes = downloadRenewalRegisterCsv(sample, { locale: 'vi', todayYmd: TODAY });
      const icsRes = downloadRenewalCalendarIcs(sample, { locale: 'vi', todayYmd: TODAY });

      expect(csvRes).toEqual({ ok: true, exportedCount: 1, excludedConfidentialCount: 0 });
      expect(icsRes).toEqual({ ok: true, exportedCount: 2, excludedConfidentialCount: 0 });
      expect(clicked.map((entry) => entry.download)).toEqual([
        `ludy-sign-renewal-register-${TODAY}.csv`,
        `ludy-sign-renewals-${TODAY}.ics`,
      ]);
      expect(revoked).toEqual(['blob:ludy-test-download', 'blob:ludy-test-download']);
    } finally {
      Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true });
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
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

  it('disables .ics button when all renewal dates are in the past while keeping CSV enabled', () => {
    const html = renderEn(
      <SignRenewalCalendar
        slug="demo"
        todayYmd={TODAY}
        renewals={[
          makeRenewal(15, {
            renewalNoticeDate: '2025-11-01',
            expiryDate: '2025-12-01',
          }),
        ]}
      />,
    );

    expect(html).not.toMatch(/disabled=""[^>]*data-testid="sign-renewal-calendar-export-csv"/);
    expect(html).toMatch(/disabled=""[^>]*data-testid="sign-renewal-calendar-export-ics"/);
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
