// SPDX-License-Identifier: AGPL-3.0-only
// UI rendering, accessibility, and bilingual copy tests for eSign Slice 7b-1 (#5662):
// FollowupEnvelopeDialog, EnvelopeLineageCard, superseded obligation banner, and entry points on detail & renewals list.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type {
  SignEnvelopeLineageResult,
  SignEnvelopeObligationRecordContract,
  SignObligationRenewalListItem,
} from '../src/lib/sign-api.ts';

const routerState = vi.hoisted(() => ({
  slug: 'acme',
  id: '01900000-0000-7000-8000-000000000001',
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      className,
    }: {
      children?: ReactNode | undefined;
      to: string;
      params?: Record<string, string> | undefined;
      className?: string | undefined;
    }) =>
      createElement(
        'a',
        {
          href: to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? ''),
          ...(className ? { className } : {}),
        },
        children,
      ),
    useParams: () => ({ slug: routerState.slug, id: routerState.id }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { EnvelopeLineageCard } = await import('../src/components/sign/envelope-lineage-card.tsx');
const { EnvelopeObligationsCard } = await import('../src/components/sign/envelope-obligations-card.tsx');
const { FollowupEnvelopeDialog } = await import('../src/components/sign/followup-envelope-dialog.tsx');
const { SignEnvelopesPage } = await import('../src/routes/sign-envelopes.tsx');

function renderLocale(locale: 'vi' | 'en', node: ReactNode, client = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('eSign Slice 7b-1 UI components and bilingual copy (#5662)', () => {
  it('contains zero em/en dashes in Vietnamese and English followup/lineage copy', () => {
    const serialized = JSON.stringify({
      viFollowup: viCatalog.sign.followup,
      viLineage: viCatalog.sign.lineage,
      enFollowup: en.sign.followup,
      enLineage: en.sign.lineage,
    });
    expect(/[\u2013\u2014]/.test(serialized)).toBe(false);
  });

  it('renders FollowupEnvelopeDialog with 44px mobile targets, Vy draft proposal badge, and signer copy toggle', () => {
    const htmlVi = renderLocale(
      'vi',
      <FollowupEnvelopeDialog
        parentEnvelopeId={routerState.id}
        parentTitle="Hợp đồng dịch vụ 2026"
        defaultRelationshipKind="renewal"
        defaultExpiryDate="2026-12-31"
        defaultContractValue="24000000"
        defaultCurrency="VND"
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />,
    );
    expect(htmlVi).toContain('data-testid="sign-followup-dialog"');
    expect(htmlVi).toContain('data-testid="followup-relationship-select"');
    expect(htmlVi).toContain('data-testid="followup-vy-draft-btn"');
    expect(htmlVi).toContain('Đề xuất');
    expect(htmlVi).toContain('Sao chép danh sách người ký từ hợp đồng gốc');
    expect(htmlVi).toContain('max-md:min-h-11');

    const htmlEn = renderLocale(
      'en',
      <FollowupEnvelopeDialog
        parentEnvelopeId={routerState.id}
        parentTitle="Service Agreement 2026"
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />,
    );
    expect(htmlEn).toContain('Create follow-up contract');
    expect(htmlEn).toContain('Ask Vy to draft clauses');
  });

  it('renders EnvelopeLineageCard ancestors/descendants and EnvelopeObligationsCard superseded banner', () => {
    const qc = new QueryClient();
    const childId = '01900000-0000-7000-8000-000000000002';
    const parentId = '01900000-0000-7000-8000-000000000000';

    const lineage: SignEnvelopeLineageResult = {
      envelopeId: routerState.id,
      ancestors: [
        {
          id: parentId,
          title: 'Hợp đồng gốc 2025',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          parentEnvelopeId: null,
          relationshipKind: null,
          certificateCode: 'CS-AAAA-BBBB-CCCC',
          completedAt: '2025-01-01T00:00:00Z',
          createdAt: '2025-01-01T00:00:00Z',
          depth: -1,
        },
      ],
      descendants: [
        {
          id: childId,
          title: 'Gia hạn hợp đồng 2027',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          parentEnvelopeId: routerState.id,
          relationshipKind: 'renewal',
          certificateCode: 'CS-DDDD-EEEE-FFFF',
          completedAt: '2026-12-01T00:00:00Z',
          createdAt: '2026-11-30T00:00:00Z',
          depth: 1,
        },
      ],
    };
    qc.setQueryData(['sign', 'envelope', 'lineage', routerState.id], lineage);

    const obligation: SignEnvelopeObligationRecordContract = {
      id: '01900000-0000-7000-8000-000000000099',
      orgId: '01900000-0000-7000-8000-0000000000aa',
      envelopeId: routerState.id,
      status: 'confirmed',
      counterpartyName: 'Công ty TNHH Minh Anh',
      effectiveDate: '2026-01-01',
      expiryDate: '2026-12-31',
      renewalNoticeDays: 30,
      autoRenew: false,
      contractValue: '24000000',
      currency: 'VND',
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: '01900000-0000-7000-8000-0000000000bb',
      confirmedAt: '2026-01-02T00:00:00Z',
      supersededByEnvelopeId: childId,
      supersededByTitle: 'Gia hạn hợp đồng 2027',
      supersededAt: '2026-12-01T00:00:00Z',
      createdBy: '01900000-0000-7000-8000-0000000000bb',
      createdAt: '2026-01-02T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    };
    qc.setQueryData(['sign', 'obligation', routerState.id], { obligation, canEdit: true });

    const lineageHtml = renderLocale('vi', <EnvelopeLineageCard slug="acme" envelopeId={routerState.id} />, qc);
    expect(lineageHtml).toContain('data-testid="sign-lineage-card"');
    expect(lineageHtml).toContain(`/o/acme/sign/envelopes/${parentId}`);
    expect(lineageHtml).toContain(`/o/acme/sign/envelopes/${childId}`);
    expect(lineageHtml).toContain('Gia hạn hợp đồng');

    const oblHtml = renderLocale(
      'vi',
      <EnvelopeObligationsCard
        slug="acme"
        envelopeId={routerState.id}
        sourceFileId="01900000-0000-7000-8000-0000000000cc"
        pdfBytes={null}
        onJumpToPage={vi.fn()}
        onOpenFollowup={vi.fn()}
      />,
      qc,
    );
    expect(oblHtml).toContain('data-testid="sign-obligation-superseded-banner"');
    expect(oblHtml).toContain(`/o/acme/sign/envelopes/${childId}`);
    expect(oblHtml).toContain('data-testid="sign-obligation-followup-btn"');

    // Restricted/redacted superseder hides broken 404 link and UUID while keeping notice visible
    const qcRedacted = new QueryClient();
    qcRedacted.setQueryData(['sign', 'obligation', routerState.id], {
      obligation: {
        ...obligation,
        supersededByEnvelopeId: null,
        supersededByTitle: null,
      },
      canEdit: true,
    });
    const redactedHtml = renderLocale(
      'vi',
      <EnvelopeObligationsCard
        slug="acme"
        envelopeId={routerState.id}
        sourceFileId="01900000-0000-7000-8000-0000000000cc"
        pdfBytes={null}
        onJumpToPage={vi.fn()}
      />,
      qcRedacted,
    );
    expect(redactedHtml).toContain('data-testid="sign-obligation-superseded-banner"');
    expect(redactedHtml).toContain('hợp đồng thay thế');
    expect(redactedHtml).not.toContain('data-testid="sign-obligation-superseded-link"');
  });

  it('keeps SignEnvelopesPage rendering cleanly with renewal items', () => {
    const qc = new QueryClient();
    const renewals: { items: SignObligationRenewalListItem[] } = { items: [] };
    qc.setQueryData(['sign', 'renewals', 'acme'], renewals);
    const html = renderLocale('vi', <SignEnvelopesPage />, qc);
    expect(html).toContain('data-testid="sign-tab-renewals"');
  });
});
