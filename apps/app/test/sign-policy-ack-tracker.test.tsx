// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Wave 44B (Slice 140, #12561): All-Staff Policy Acknowledgement Tracker & Compliance Export.
// Covers batch grouping, Pending/Signed/Declined classification & filtering, Vietnamese/English Zalo reminder copy,
// UTF-8 BOM formula-safe CSV export, 1-page printable HR compliance summary, AI-off parity, and i18n key parity.
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeSummary } from '../src/lib/sign-api.ts';

vitest.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-mock': 'dialog' }, children),
  DialogContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', { 'data-mock': 'dialog-content', 'data-testid': rest['data-testid'] }, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('header', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h1', null, children),
}));

vitest.mock('@tanstack/react-router', () => ({
  Link: ({ children, className, 'data-testid': testId }: { children?: ReactNode; className?: string; 'data-testid'?: string }) =>
    createElement('a', { className, 'data-testid': testId }, children),
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off' as const, reason: 'ai_off' }),
}));

vitest.mock('../src/lib/coworker-names.ts', () => ({
  useCoworkerNames: () => ({
    gm: 'Vy',
    finance: 'Ly',
    sales: 'Uy',
    marketing: 'Dy',
    analytics: 'Ty',
  }),
}));

vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({
      children,
      'data-testid': testId,
      disabled,
    }: {
      children?: ReactNode;
      'data-testid'?: string;
      disabled?: boolean;
    }) => h('button', { type: 'button', 'data-testid': testId, disabled }, children),
  };
});

import {
  PolicyAckTrackerDialog,
  buildPolicyComplianceCsv,
  buildPolicyCompliancePrintHtml,
  buildPolicyZaloReminder,
  classifyPolicyAckStatus,
  filterPolicyAckRows,
  groupPolicyAckBatches,
  isPolicyKeywordTitle,
  policyComplianceCsvFilename,
  policyCompliancePrintFilename,
} from '../src/components/sign/policy-ack-tracker.tsx';

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> = {}): SignEnvelopeSummary {
  return {
    id: '00000000-0000-7000-8000-000000000001',
    title: 'Nội quy lao động 2027',
    status: 'sent',
    routingMode: 'parallel',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: null,
    inspectStatus: 'passed',
    sealStatus: null,
    certificateCode: null,
    pageCount: 4,
    expiresAt: '2027-03-01T16:59:00.000Z',
    sentAt: '2027-02-01T02:00:00.000Z',
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'user-owner',
    createdAt: '2027-02-01T01:55:00.000Z',
    updatedAt: '2027-02-01T02:00:00.000Z',
    signerSummary: { total: 1, signed: 0, waitingForMe: false },
    recipients: [
      {
        displayName: 'Nguyễn Văn An',
        initials: 'NA',
        status: 'pending',
        signerRole: 'signer',
        viewedAt: null,
        signedAt: null,
      },
    ],
    ...overrides,
  };
}

function renderDialog(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Wave 44B PolicyAckTracker (#12561)', () => {
  const sampleBatchEnvelopes: SignEnvelopeSummary[] = [
    makeEnvelope({
      id: '00000000-0000-7000-8000-000000000101',
      title: 'Nội quy lao động 2027',
      status: 'completed',
      completedAt: '2027-02-02T03:00:00.000Z',
      certificateCode: 'CS-2027-0001',
      signerSummary: { total: 1, signed: 1, waitingForMe: false },
      recipients: [
        {
          displayName: 'Trần Thị Bình',
          initials: 'TB',
          status: 'signed',
          signerRole: 'signer',
          viewedAt: '2027-02-02T02:50:00.000Z',
          signedAt: '2027-02-02T03:00:00.000Z',
        },
      ],
    }),
    makeEnvelope({
      id: '00000000-0000-7000-8000-000000000102',
      title: 'Nội quy lao động 2027',
      status: 'in_progress',
      recipients: [
        {
          displayName: 'Nguyễn Văn An',
          initials: 'NA',
          status: 'viewed',
          signerRole: 'signer',
          viewedAt: '2027-02-02T04:00:00.000Z',
          signedAt: null,
        },
      ],
    }),
    makeEnvelope({
      id: '00000000-0000-7000-8000-000000000103',
      title: 'Nội quy lao động 2027',
      status: 'declined',
      declinedAt: '2027-02-02T05:00:00.000Z',
      recipients: [
        {
          displayName: 'Lê Minh Cường',
          initials: 'LC',
          status: 'declined',
          signerRole: 'signer',
          viewedAt: '2027-02-02T04:55:00.000Z',
          signedAt: null,
        },
      ],
    }),
    makeEnvelope({
      id: '00000000-0000-7000-8000-000000000104',
      title: 'Nội quy lao động 2027',
      status: 'draft',
    }),
    makeEnvelope({
      id: '00000000-0000-7000-8000-000000000105',
      title: 'Hợp đồng mua bán đơn lẻ',
      status: 'sent',
      sourceKind: 'crm_order',
    }),
  ];

  it('groups standalone policy envelopes, excludes drafts/voided/non-standalone, and computes completion %', () => {
    const groups = groupPolicyAckBatches(sampleBatchEnvelopes, 'vi');
    expect(groups).toHaveLength(1);
    const batch = groups[0]!;
    expect(batch.title).toBe('Nội quy lao động 2027');
    expect(batch.total).toBe(3);
    expect(batch.signedCount).toBe(1);
    expect(batch.pendingCount).toBe(1);
    expect(batch.declinedCount).toBe(1);
    expect(batch.completionPct).toBe(33);
    // Pending sorted first, then declined, then signed
    expect(batch.rows.map((r) => r.status)).toEqual(['pending', 'declined', 'signed']);
  });

  it('detects policy keywords for 1-person OPC batches and ignores unrelated single envelopes', () => {
    expect(isPolicyKeywordTitle('Sổ tay nhân viên Q1/2027')).toBe(true);
    expect(isPolicyKeywordTitle('Employee Handbook 2027')).toBe(true);
    expect(isPolicyKeywordTitle('Hợp đồng thuê văn phòng')).toBe(false);

    const groups = groupPolicyAckBatches([
      makeEnvelope({ id: '00000000-0000-7000-8000-000000000201', title: 'Sổ tay nhân viên 2027' }),
      makeEnvelope({ id: '00000000-0000-7000-8000-000000000202', title: 'Hợp đồng thuê văn phòng' }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.title).toBe('Sổ tay nhân viên 2027');
  });

  it('classifies signed, pending, declined, and expired statuses accurately', () => {
    expect(classifyPolicyAckStatus(makeEnvelope({ status: 'completed' }))).toBe('signed');
    expect(classifyPolicyAckStatus(makeEnvelope({ status: 'sent' }))).toBe('pending');
    expect(classifyPolicyAckStatus(makeEnvelope({ status: 'declined' }))).toBe('declined');
    expect(classifyPolicyAckStatus(makeEnvelope({ status: 'expired' }))).toBe('declined');
    // Multi-recipient in_progress stays pending even if first recipient signed
    expect(
      classifyPolicyAckStatus(
        makeEnvelope({
          status: 'in_progress',
          recipients: [
            { displayName: 'A', initials: 'A', status: 'signed', signerRole: 'signer' },
            { displayName: 'B', initials: 'B', status: 'pending', signerRole: 'signer' },
          ],
        }),
      ),
    ).toBe('pending');
  });

  it('filters rows by Pending / Signed / Declined and accent-insensitive Vietnamese search', () => {
    const batch = groupPolicyAckBatches(sampleBatchEnvelopes, 'vi')[0]!;
    expect(filterPolicyAckRows(batch.rows, 'pending')).toHaveLength(1);
    expect(filterPolicyAckRows(batch.rows, 'signed')).toHaveLength(1);
    expect(filterPolicyAckRows(batch.rows, 'declined')).toHaveLength(1);
    expect(filterPolicyAckRows(batch.rows, 'all', 'binh')).toHaveLength(1);
    expect(filterPolicyAckRows(batch.rows, 'all', 'cs-2027-0001')).toHaveLength(1);
  });

  it('builds clean Vietnamese and English Zalo/SMS reminders with zero em dashes', () => {
    const batch = groupPolicyAckBatches(sampleBatchEnvelopes, 'vi')[0]!;
    const viReminder = buildPolicyZaloReminder(batch, 'vi');
    expect(viReminder.pendingCount).toBe(1);
    expect(viReminder.text).toContain('Nội quy lao động 2027');
    expect(viReminder.text).toContain('Nguyễn Văn An');
    expect(viReminder.text).toContain('1/3');
    expect(viReminder.text).not.toMatch(/[\u2013\u2014]/);

    const enReminder = buildPolicyZaloReminder(batch, 'en');
    expect(enReminder.text).toContain('[Policy Sign-Off Reminder]');
    expect(enReminder.text).toContain('Nguyễn Văn An');
    expect(enReminder.text).not.toMatch(/[\u2013\u2014]/);
  });

  it('exports UTF-8 BOM CSV with formula-injection neutralization and safe filenames', () => {
    const batch = groupPolicyAckBatches(
      [
        makeEnvelope({
          id: '00000000-0000-7000-8000-000000000301',
          title: 'Chính sách bảo mật',
          status: 'completed',
          recipients: [
            {
              displayName: '=CMD("calc")',
              initials: 'CM',
              status: 'signed',
              signerRole: 'signer',
            },
          ],
        }),
        makeEnvelope({
          id: '00000000-0000-7000-8000-000000000302',
          title: 'Chính sách bảo mật',
          status: 'sent',
        }),
      ],
      'vi',
    )[0]!;

    const csv = buildPolicyComplianceCsv(batch, batch.rows, 'vi');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain("'=CMD(\"\"calc\"\")");
    expect(policyComplianceCsvFilename('Nội quy lao động 2027', '2027-02-05')).toBe(
      'ludy-policy-ack-noi-quy-lao-dong-2027-2027-02-05.csv',
    );
    expect(policyCompliancePrintFilename('Nội quy lao động 2027', '2027-02-05')).toBe(
      'ludy-policy-ack-noi-quy-lao-dong-2027-2027-02-05.html',
    );
  });

  it('generates escaped 1-page printable HR compliance summary HTML', () => {
    const batch = groupPolicyAckBatches(sampleBatchEnvelopes, 'vi')[0]!;
    const html = buildPolicyCompliancePrintHtml({
      batch,
      rows: batch.rows,
      filterLabel: 'Tất cả',
      orgName: 'Công ty <Test> & Co',
      generatedAtLabel: '02/02/2027 10:00',
      locale: 'vi',
    });
    expect(html).toContain('Biên bản tổng hợp xác nhận chính sách nội bộ');
    expect(html).toContain('Công ty &lt;Test&gt; &amp; Co');
    expect(html).toContain('Người lập báo cáo (HR / Hành chính)');
    expect(html).toContain('Giám đốc xác nhận');
    expect(html).not.toMatch(/[\u2013\u2014]/);
  });

  it('picks the actual signer rather than a leading approver for staff name and status', () => {
    const groups = groupPolicyAckBatches([
      makeEnvelope({
        id: '00000000-0000-7000-8000-000000000401',
        title: 'Sổ tay nhân viên 2027',
        status: 'in_progress',
        recipients: [
          { displayName: 'HR Approver', initials: 'HA', status: 'signed', signerRole: 'approver' },
          { displayName: 'Phạm Thị Dung', initials: 'PD', status: 'pending', signerRole: 'signer' },
        ],
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.rows[0]?.staffName).toBe('Phạm Thị Dung');
    expect(groups[0]?.rows[0]?.status).toBe('pending');
  });

  it('renders PolicyAckTrackerDialog cleanly via SSR in VI and EN with AI off and 44px touch targets', () => {
    const viHtml = renderDialog(
      <PolicyAckTrackerDialog
        open
        onOpenChange={() => {}}
        envelopes={sampleBatchEnvelopes}
        slug="demo"
        orgName="Ludy Demo"
        hasMore
      />,
      'vi',
    );
    expect(viHtml).toContain('sign-policy-ack-tracker-dialog');
    expect(viHtml).toContain('sign-policy-ack-truncated-note');
    expect(viHtml).toContain('Nội quy lao động 2027');
    expect(viHtml).toContain('sign-policy-ack-copy-zalo-btn');
    expect(viHtml).toContain('sign-policy-ack-export-csv-btn');
    expect(viHtml).toContain('sign-policy-ack-print-btn');
    expect(viHtml).toContain('sign-policy-ack-ai-off-notice');
    expect(viHtml).toContain('min-h-11');

    const enHtml = renderDialog(
      <PolicyAckTrackerDialog
        open
        onOpenChange={() => {}}
        envelopes={sampleBatchEnvelopes}
        slug="demo"
      />,
      'en',
    );
    expect(enHtml).toContain('All-staff policy acknowledgement tracker');
    expect(enHtml).toContain('Export CSV (Excel)');
  });

  it('keeps full VI and EN i18n key parity for sign.policyTracker', () => {
    const viKeys = Object.keys(vi.sign.policyTracker).sort();
    const enKeys = Object.keys(en.sign.policyTracker).sort();
    expect(viKeys).toEqual(enKeys);
  });
});
