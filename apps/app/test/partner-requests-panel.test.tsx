// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Finance Inbox panel tests (#11953, Refs #11267, ADR-0070):
// verifies auto-hide for non-partner SMEs, open partner document requests with bank-line context
// and 1-click upload controls, partner proposal badges + human approval gate links, role gating,
// 44px mobile touch targets, AI-off operation, and zero vendor/coworker-chat clutter.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { PartnerInboxResponse } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const qcHolder = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children: ReactNode;
    [key: string]: unknown;
  }) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
      }
    }
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcHolder.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve(undefined) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: qcHolder.current,
    errorMessage: String,
    uploadDocument: vi.fn(),
  };
});

const { PartnerRequestsPanel, fulfillPartnerDocumentUpload, shouldShowPartnerRequestsPanel } = await import(
  '../src/components/finance/partner-requests-panel.tsx'
);

function renderPanel(opts: {
  inbox?: PartnerInboxResponse;
  role?: string;
  locale?: 'vi' | 'en';
  ready?: boolean;
}): string {
  const qc = qcHolder.current;
  qc.clear();
  if (opts.inbox) {
    qc.setQueryData(['financePartnerConnect', 'partnerInbox'], opts.inbox);
  }
  const locale = opts.locale ?? 'vi';
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <PartnerRequestsPanel
          slug="acme-vn"
          legalEntityId="00000000-0000-4000-8000-000000000010"
          ready={opts.ready ?? true}
          role={opts.role ?? 'owner'}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('PartnerRequestsPanel (#11953)', () => {
  it('auto-hides completely for non-partner SMEs and viewers', () => {
    expect(shouldShowPartnerRequestsPanel(undefined)).toBe(false);
    expect(
      shouldShowPartnerRequestsPanel({
        hasPartnerGrants: false,
        activeGrantCount: 0,
        documentRequests: [],
        proposals: [],
      }),
    ).toBe(false);
    expect(
      shouldShowPartnerRequestsPanel({
        hasPartnerGrants: true,
        activeGrantCount: 0,
        documentRequests: [],
        proposals: [],
      }),
    ).toBe(false);

    const htmlNoGrants = renderPanel({
      inbox: {
        hasPartnerGrants: false,
        activeGrantCount: 0,
        documentRequests: [],
        proposals: [],
      },
      role: 'owner',
    });
    expect(htmlNoGrants).toBe('');

    const htmlViewer = renderPanel({
      inbox: {
        hasPartnerGrants: true,
        activeGrantCount: 1,
        documentRequests: [],
        proposals: [],
      },
      role: 'viewer',
    });
    expect(htmlViewer).toBe('');
  });

  it('renders open partner document requests with bank-line context, 44px upload targets, and partner proposals', () => {
    const inbox: PartnerInboxResponse = {
      hasPartnerGrants: true,
      activeGrantCount: 1,
      documentRequests: [
        {
          id: '00000000-0000-4000-8000-000000000101',
          legalEntityId: '00000000-0000-4000-8000-000000000010',
          status: 'draft',
          partnerGrantId: '00000000-0000-4000-8000-000000000201',
          partnerName: 'External Bookkeeping Co',
          recipientName: 'Minh Owner',
          dueDate: '2026-12-10',
          overdue: true,
          note: 'Please attach the VAT invoice for office supplies.',
          openItemCount: 1,
          receivedItemCount: 0,
          totalItemCount: 1,
          generalFileCount: 0,
          items: [
            {
              id: '00000000-0000-4000-8000-000000000301',
              bankLineId: '00000000-0000-4000-8000-000000000401',
              status: 'pending',
              receivedFileCount: 0,
              bankAccount: '1121-VCB',
              valueDate: '2026-12-05',
              amount: '-2500000',
              currency: 'VND',
              description: 'Chuyen khoan mua van phong pham',
            },
          ],
          createdAt: '2026-12-06T08:00:00.000Z',
          updatedAt: '2026-12-06T08:00:00.000Z',
        },
      ],
      proposals: [
        {
          id: '00000000-0000-4000-8000-000000000501',
          kind: 'journal',
          status: 'pending_approval',
          legalEntityId: '00000000-0000-4000-8000-000000000010',
          partnerGrantId: '00000000-0000-4000-8000-000000000201',
          partnerName: 'External Bookkeeping Co',
          summary: 'Accrue December office rent',
          currency: 'VND',
          totalAmount: '15000000',
          reviewerNote: null,
          createdAt: '2026-12-20T09:00:00.000Z',
          decidedAt: null,
        },
        {
          id: '00000000-0000-4000-8000-000000000502',
          kind: 'reconciliation',
          status: 'pending_approval',
          legalEntityId: '00000000-0000-4000-8000-000000000010',
          partnerGrantId: '00000000-0000-4000-8000-000000000201',
          partnerName: 'External Bookkeeping Co',
          summary: 'Match bank line 1121-VCB with BC00012',
          currency: 'VND',
          totalAmount: '2500000',
          reviewerNote: null,
          createdAt: '2026-12-21T09:00:00.000Z',
          decidedAt: null,
        },
      ],
    };

    const htmlVi = renderPanel({ inbox, role: 'owner', locale: 'vi' });
    expect(htmlVi).toContain('data-testid="partner-requests-panel"');
    expect(htmlVi).toContain('External Bookkeeping Co');
    expect(htmlVi).toContain('data-testid="partner-inbox-doc-request-overdue"');
    expect(htmlVi).toContain('Chuyen khoan mua van phong pham');
    expect(htmlVi).toMatch(/2[.,]500[.,]000/);
    expect(htmlVi).toMatch(/15[.,]000[.,]000/);
    expect(htmlVi).not.toContain('₫ VND');
    expect(htmlVi).toContain('data-testid="partner-inbox-upload-request-btn"');
    expect(htmlVi).toContain('data-testid="partner-inbox-upload-item-btn"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('Accrue December office rent');
    expect(htmlVi).toContain('Match bank line 1121-VCB with BC00012');
    expect(htmlVi).toContain('/acme-vn/inbox/00000000-0000-4000-8000-000000000501');
    expect(htmlVi).toContain('/acme-vn/inbox/00000000-0000-4000-8000-000000000502');
    expect(htmlVi).not.toContain('Hỏi Ly');
    expect(htmlVi.toLowerCase()).not.toContain('an nhan');

    const htmlMemberEn = renderPanel({ inbox, role: 'member', locale: 'en' });
    expect(htmlMemberEn).toContain('Only an owner or admin can approve and post this partner proposal.');
    expect(htmlMemberEn).toContain('Journal proposal');
    expect(htmlMemberEn).toContain('Reconciliation proposal');
  });

  it('passes Uploaded.fileId to fulfill mutation for both line-level and general uploads', async () => {
    const fileId = '00000000-0000-4000-8000-000000000999';
    const requestId = '00000000-0000-4000-8000-000000000101';
    const legalEntityId = '00000000-0000-4000-8000-000000000010';
    const itemId = '00000000-0000-4000-8000-000000000301';
    const file = new File(['%PDF-1.4'], 'vat-invoice.pdf', { type: 'application/pdf' });

    const upload = vi.fn().mockResolvedValue({ fileId, duplicate: false });
    const fulfill = vi.fn().mockResolvedValue({
      requestId,
      itemId,
      fileId,
      requestStatus: 'partially_received',
      itemStatus: 'received',
      alreadyAttached: false,
    });

    await fulfillPartnerDocumentUpload(file, { requestId, legalEntityId, itemId }, { upload, fulfill });
    expect(upload).toHaveBeenCalledWith(file, legalEntityId);
    expect(fulfill).toHaveBeenCalledWith({ requestId, itemId, fileId });

    fulfill.mockClear();
    await fulfillPartnerDocumentUpload(file, { requestId, legalEntityId }, { upload, fulfill });
    expect(fulfill).toHaveBeenCalledWith({ requestId, fileId });
  });
});
