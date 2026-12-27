// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 44 (#8002):
//   - Decimal settlement calculation (paid vs pending/overdue, excluding waived)
//   - Protocol kind to SignFollowupRelationshipKind mapping
//   - SignContractDraftVariables builder & offline A4 PDF fallback
//   - PostSealBridgeCard 1-click button & AcceptanceLiquidationDialog SSR rendering
//   - VI/EN i18n catalog completeness under sign.acceptanceProtocol
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { zSignContractDraftVariables } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_ACCEPTANCE_PROTOCOL_KINDS,
  buildAcceptanceProtocolDraftVariables,
  buildDefaultProtocolTitle,
  computeProtocolSettlementSummary,
  mapProtocolKindToRelationshipKind,
  resolveProtocolParties,
} from '../src/lib/sign-acceptance-protocol.ts';
import { buildOfflineStarterContractPdfBytes } from '../src/lib/sign-starter-pdf.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['sign', 'finance'] as string[],
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => path,
  serverOrigin: () => 'http://localhost',
}));

vi.mock('../src/lib/org-modules.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/org-modules.ts')>('../src/lib/org-modules.ts');
  return {
    ...actual,
    installedModules: () => testState.modules,
  };
});

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => vi.fn(),
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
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
    queryClient: testState.qc,
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    getEnvelope: vi.fn().mockResolvedValue({ signers: [] }),
    listInstallments: vi.fn().mockResolvedValue({ items: [] }),
    getObligation: vi.fn().mockResolvedValue({ obligation: null }),
    listKycChecks: vi.fn().mockResolvedValue({ items: [] }),
    renderStarterContractPdf: vi.fn(),
    createFollowupEnvelope: vi.fn(),
    draftPostSealSummary: vi.fn(),
    getPostSealState: vi.fn().mockResolvedValue({
      state: {
        envelopeId: 'env-1',
        contractDirection: 'revenue',
        salesInvoiceDraftId: null,
        expenseBillRefId: null,
        projectId: null,
        crmSyncedAt: null,
        opsStatus: 'pending',
        updatedBy: null,
        updatedAt: null,
        persisted: false,
      },
    }),
    recordPostSealAction: vi.fn(),
  },
  uploadSignPdf: vi.fn(),
}));

const { PostSealBridgeCard } = await import('../src/components/sign/post-seal-bridge-card.tsx');
const { AcceptanceLiquidationDialog } = await import(
  '../src/components/sign/acceptance-liquidation-dialog.tsx'
);

const SAMPLE_ENVELOPE = {
  id: '01900000-0000-7000-8000-000000004401',
  title: 'Hợp đồng thiết kế hệ thống ERP 2026',
  status: 'completed',
  sealStatus: 'sealed',
  certificateCode: 'CS-4401-ABCD-9999',
  sourceKind: 'standalone',
  sourceId: null,
  createdAt: '2026-12-01T08:00:00.000Z',
  completedAt: '2026-12-05T10:00:00.000Z',
};

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  testState.modules = ['sign', 'finance'];
  testState.qc.clear();
});

afterEach(() => {
  testState.qc.clear();
  vi.restoreAllMocks();
});

describe('sign-acceptance-protocol Decimal settlement math (#8002)', () => {
  it('computes paid, pending, overdue, and excludes waived installments with Decimal precision', () => {
    const summary = computeProtocolSettlementSummary({
      parentContractValueVnd: '50000000',
      installments: [
        { amount: '20000000', status: 'paid', dueDate: '2026-11-15' },
        { amount: '15000000', status: 'pending', dueDate: '2026-12-01' },
        { amount: '10000000', status: 'pending', dueDate: '2026-12-20' },
        { amount: '5000000', status: 'waived', dueDate: '2026-12-30' },
      ],
      todayIso: '2026-12-10',
    });

    expect(summary.totalValueVnd).toBe('50000000');
    expect(summary.paidAmountVnd).toBe('20000000');
    expect(summary.remainingAmountVnd).toBe('25000000');
    expect(summary.paidCount).toBe(1);
    expect(summary.pendingCount).toBe(2);
    expect(summary.overdueCount).toBe(1);
    expect(summary.waivedCount).toBe(1);
    expect(summary.hasInstallments).toBe(true);
    expect(summary.fullySettled).toBe(false);
  });

  it('marks contract fully settled when paid plus waived covers all installments', () => {
    const summary = computeProtocolSettlementSummary({
      parentContractValueVnd: '30000000',
      installments: [
        { amount: '25000000', status: 'paid', dueDate: '2026-11-20' },
        { amount: '5000000', status: 'waived', dueDate: '2026-12-01' },
      ],
      todayIso: '2026-12-10',
    });

    expect(summary.totalValueVnd).toBe('30000000');
    expect(summary.paidAmountVnd).toBe('25000000');
    expect(summary.remainingAmountVnd).toBe('0');
    expect(summary.fullySettled).toBe(true);
  });

  it('derives total from active installments when parent contract value is missing', () => {
    const summary = computeProtocolSettlementSummary({
      parentContractValueVnd: null,
      installments: [
        { amount: '12500000.5', status: 'paid', dueDate: '2026-11-10' },
        { amount: '7499999.5', status: 'pending', dueDate: '2026-12-15' },
      ],
      todayIso: '2026-12-10',
    });

    expect(summary.totalValueVnd).toBe('20000000');
    expect(summary.paidAmountVnd).toBe('12500000.5');
    expect(summary.remainingAmountVnd).toBe('7499999.5');
    expect(summary.fullySettled).toBe(false);
  });

  it('handles parent value without installments cleanly', () => {
    const summary = computeProtocolSettlementSummary({
      parentContractValueVnd: '18000000',
      installments: [],
      todayIso: '2026-12-10',
    });

    expect(summary.totalValueVnd).toBe('18000000');
    expect(summary.paidAmountVnd).toBe('0');
    expect(summary.remainingAmountVnd).toBe('18000000');
    expect(summary.hasInstallments).toBe(false);
    expect(summary.fullySettled).toBe(false);
  });
});

describe('sign-acceptance-protocol lineage mapping and draft builder (#8002)', () => {
  it('maps protocol kinds to existing SignFollowupRelationshipKind values', () => {
    expect(mapProtocolKindToRelationshipKind('acceptance_minutes')).toBe('addendum');
    expect(mapProtocolKindToRelationshipKind('liquidation_minutes')).toBe('termination');
    expect(mapProtocolKindToRelationshipKind('combined_acceptance_liquidation')).toBe('termination');
    expect(SIGN_ACCEPTANCE_PROTOCOL_KINDS).toHaveLength(3);
  });

  it('resolves counterparties from signers and buyer metadata', () => {
    const parties = resolveProtocolParties({
      signers: [
        { name: 'Công ty TNHH Sao Việt', roleLabel: 'Giám đốc' },
        { name: 'Nguyễn Văn Bình', roleLabel: 'Đại diện mua hàng' },
      ],
      buyerName: 'Công ty Cổ phần Minh Khang',
      buyerTaxCode: '0312345678',
      locale: 'vi',
    });

    expect(parties.partyA.name).toBe('Công ty TNHH Sao Việt');
    expect(parties.partyA.roleTitle).toBe('Giám đốc');
    expect(parties.partyB.name).toBe('Công ty Cổ phần Minh Khang');
    expect(parties.partyB.taxCode).toBe('0312345678');
    expect(parties.partyB.representative).toBe('Nguyễn Văn Bình');
  });

  it('builds schema-valid SignContractDraftVariables and offline PDF bytes with neutralized tags', () => {
    const settlement = computeProtocolSettlementSummary({
      parentContractValueVnd: '40000000',
      installments: [
        { amount: '20000000', status: 'paid', dueDate: '2026-11-20' },
        { amount: '20000000', status: 'pending', dueDate: '2026-12-20' },
      ],
      todayIso: '2026-12-10',
    });

    const vars = buildAcceptanceProtocolDraftVariables({
      protocolKind: 'combined_acceptance_liquidation',
      parentTitle: 'Hợp đồng {{inject}} 2026',
      parentCertificateCode: 'CS-4401-ABCD-9999',
      effectiveDate: '2026-12-10',
      signers: [
        { name: 'Công ty TNHH Sao Việt', roleLabel: 'Bên cung cấp' },
        { name: 'Trần Thị Hoa', roleLabel: 'Bên sử dụng' },
      ],
      buyerName: 'Công ty Cổ phần Minh Khang',
      buyerTaxCode: '0312345678',
      settlement,
      notes: 'Đã bàn giao đủ 3 phân hệ {{signature, r1}}.',
      locale: 'vi',
    });

    const parsed = zSignContractDraftVariables.safeParse(vars);
    expect(parsed.success).toBe(true);
    expect(vars.templateKind).toBe('combined_acceptance_liquidation');
    expect(vars.contractValue).toBe('40000000');
    expect(vars.scopeSummary).not.toContain('{{');
    expect(vars.customClauses).toHaveLength(2);
    expect(vars.customClauses[0]?.body).not.toContain('{{');
    expect(vars.customClauses[1]?.body).toContain('40.000.000 VND');
    expect(vars.customClauses[1]?.body).toContain('20.000.000 VND');

    const pdfBytes = buildOfflineStarterContractPdfBytes(vars);
    const pdfText = new TextDecoder().decode(pdfBytes);
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText).toContain('{{signature, r1}}');
    expect(pdfText).toContain('{{signature, r2}}');

    expect(buildDefaultProtocolTitle('acceptance_minutes', 'HĐ 01', 'vi')).toBe('Biên bản nghiệm thu - HĐ 01');
    expect(buildDefaultProtocolTitle('liquidation_minutes', 'Contract 01', 'en')).toBe(
      'Liquidation minutes - Contract 01',
    );
  });
});

describe('PostSealBridgeCard & AcceptanceLiquidationDialog SSR (#8002)', () => {
  it('mounts 1-click acceptance/liquidation button on completed sealed non-confidential envelopes', () => {
    const html = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={SAMPLE_ENVELOPE} deposit={null} canEdit />,
      'vi',
    );
    expect(html).toContain('post-seal-acceptance-protocol-btn');
    expect(html).toContain('Tạo biên bản nghiệm thu / thanh lý');

    const readOnlyHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={SAMPLE_ENVELOPE} deposit={null} canEdit={false} />,
      'vi',
    );
    expect(readOnlyHtml).not.toContain('post-seal-acceptance-protocol-btn');

    const hrHtml = renderWithIntl(
      <PostSealBridgeCard
        slug="acme"
        envelope={{ ...SAMPLE_ENVELOPE, sourceKind: 'hr_contract' }}
        deposit={null}
        canEdit
      />,
      'vi',
    );
    expect(hrHtml).toBe('');
  });

  it('renders AcceptanceLiquidationDialog with 3 modes, counterparties, and VietQR settlement totals', () => {
    testState.qc.setQueryData(['sign', 'envelope', SAMPLE_ENVELOPE.id], {
      signers: [
        { name: 'Công ty TNHH Sao Việt', roleLabel: 'Giám đốc' },
        { name: 'Nguyễn Văn Bình', roleLabel: 'Đại diện' },
      ],
    });
    testState.qc.setQueryData(['sign', 'installments', SAMPLE_ENVELOPE.id], {
      items: [
        { amount: '15000000', status: 'paid', dueDate: '2026-11-15' },
        { amount: '25000000', status: 'pending', dueDate: '2026-12-01' },
      ],
    });

    const html = renderWithIntl(
      <AcceptanceLiquidationDialog
        open
        onOpenChange={vi.fn()}
        slug="acme"
        envelope={SAMPLE_ENVELOPE}
        parentContractValueVnd="40000000"
        buyerName="Công ty Cổ phần Minh Khang"
        buyerTaxCode="0312345678"
        canEdit
      />,
      'vi',
    );

    expect(html).toContain('acceptance-liquidation-dialog');
    expect(html).toContain('acceptance-protocol-mode-acceptance_minutes');
    expect(html).toContain('acceptance-protocol-mode-liquidation_minutes');
    expect(html).toContain('acceptance-protocol-mode-combined_acceptance_liquidation');
    expect(html).toContain('Biên bản nghiệm thu');
    expect(html).toContain('Biên bản thanh lý');
    expect(html).toContain('Nghiệm thu &amp; Thanh lý gộp');
    expect(html).toContain('Công ty TNHH Sao Việt');
    expect(html).toContain('Công ty Cổ phần Minh Khang (MST 0312345678)');
    expect(html).toContain('acceptance-protocol-total');
    expect(html).toContain('acceptance-protocol-paid');
    expect(html).toContain('acceptance-protocol-remaining');
    expect(html).toContain('acceptance-protocol-submit-btn');
  });

  it('defines matching VI and EN keys under sign.acceptanceProtocol without em or en dashes', () => {
    const viNs = viMessages.sign.acceptanceProtocol;
    const enNs = en.sign.acceptanceProtocol;
    expect(Object.keys(viNs).sort()).toEqual(Object.keys(enNs).sort());
    expect(Object.keys(viNs.modes).sort()).toEqual(Object.keys(enNs.modes).sort());

    const allStrings: string[] = [
      ...(Object.values(viNs) as unknown[]).filter((v): v is string => typeof v === 'string'),
      ...Object.values(viNs.modes),
      ...(Object.values(enNs) as unknown[]).filter((v): v is string => typeof v === 'string'),
      ...Object.values(enNs.modes),
    ];
    for (const s of allStrings) {
      expect(s.trim().length).toBeGreaterThan(0);
      expect(s).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
