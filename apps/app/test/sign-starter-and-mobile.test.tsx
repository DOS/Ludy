// SPDX-License-Identifier: AGPL-3.0-only
// Component, accessibility, i18n, and API wrapper tests for eSign Slice 12b (#6668):
// - SignStarterGallery (6 Vietnamese SME starter templates, featured order, 4-card compact mode, 44px actions)
// - ContractDrafterDialog (initialKind, office_house_lease, Vy 1-sentence brief pre-fill, AI-off fallback, paired labels)
// - SignCeremonyReadyView mobile bottom dock (progressbar, Next field -> Finish CTA without bypassing consent, approver suppression)
// - SignaturePadModal mobile bottom sheet classes & 44px controls
// - VI/EN i18n key parity and zero em dashes in English copy
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SIGN_STARTER_TEMPLATE_KINDS } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const routerState = vi.hoisted(() => ({
  slug: 'acme',
  id: '01900000-0000-7000-8000-000000000012',
}));

const clientMocks = vi.hoisted(() => ({
  starterCatalog: vi.fn(),
  installStarter: vi.fn(),
  prefillFromBrief: vi.fn(),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      className?: string;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? ''),
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      ),
    useParams: () => ({ slug: routerState.slug, id: routerState.id }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, className, ...rest }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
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
    client: {
      sign: {
        template: {
          starterCatalog: clientMocks.starterCatalog,
          installStarter: clientMocks.installStarter,
        },
        drafter: {
          prefillFromBrief: clientMocks.prefillFromBrief,
        },
      },
    },
    getCurrentOrg: () => routerState.slug,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { signApi } = await import('../src/lib/sign-api.ts');
const { SignStarterGallery } = await import(
  '../src/components/sign/sign-starter-gallery.tsx'
);
const { ContractDrafterDialog } = await import('../src/components/sign/contract-drafter-dialog.tsx');
const { SignCeremonyReadyView } = await import('../src/routes/sign-ceremony.tsx');
const { SignaturePadModal } = await import('../src/components/sign/signature-pad-modal.tsx');

afterEach(() => {
  vi.clearAllMocks();
});

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi', qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (/type="hidden"/.test(tag)) continue;
    const idMatch = /\bid="([^"]+)"/.exec(tag);
    const ariaLabelMatch = /\baria-label="([^"]+)"/.exec(tag);
    expect(Boolean((idMatch && labelForMatches.has(idMatch[1]!)) || ariaLabelMatch), `Unlabelled control: ${tag}`).toBe(
      true,
    );
  }
}

describe('Slice 12b signApi wrappers (#6668)', () => {
  it('delegates starterCatalog, installStarter, and prefillFromBrief to the oRPC client', async () => {
    clientMocks.starterCatalog.mockResolvedValueOnce(
      SIGN_STARTER_TEMPLATE_KINDS.map((kind, idx) => ({
        kind,
        category: 'commercial' as const,
        labelVi: kind,
        labelEn: kind,
        descriptionVi: kind,
        descriptionEn: kind,
        estimatedMinutes: 2,
        requiresValue: true,
        defaultRolesCount: 2,
        defaultFieldsCount: 6,
        featuredOrder: idx + 1,
      })),
    );
    clientMocks.installStarter.mockResolvedValueOnce({
      templateId: '01900000-0000-7000-8000-000000000101',
      sourceFileId: '01900000-0000-7000-8000-000000000102',
      version: 1,
      rolesCount: 2,
      fieldsCount: 6,
      pageCount: 1,
    });
    clientMocks.prefillFromBrief.mockResolvedValueOnce({
      status: 'ok',
      tainted: true,
      variables: {
        templateKind: 'office_house_lease',
        partyB: { name: 'Cong ty Minh Anh' },
        scopeSummary: 'Thue van phong 12 thang',
        contractValue: '25000000',
        currency: 'VND',
      },
      customClauses: [],
      aiSuggestedKeys: ['partyB.name', 'scopeSummary', 'contractValue'],
      summary: 'Da dien san thong tin',
    });

    const catalogRes = await signApi.starterCatalog();
    expect(catalogRes).toHaveLength(14);
    expect(clientMocks.starterCatalog).toHaveBeenCalledTimes(1);

    const installRes = await signApi.installStarter({ kind: 'office_house_lease' });
    expect(installRes.rolesCount).toBe(2);
    expect(installRes.fieldsCount).toBe(6);
    expect(clientMocks.installStarter).toHaveBeenCalledWith({ kind: 'office_house_lease' });

    const prefillRes = await signApi.prefillFromBrief({
      kind: 'office_house_lease',
      brief: 'Thue van phong 12 thang voi Cong ty Minh Anh gia 25 trieu',
      language: 'vi',
    });
    expect(prefillRes.tainted).toBe(true);
    expect(prefillRes.aiSuggestedKeys).toContain('partyB.name');
    expect(clientMocks.prefillFromBrief).toHaveBeenCalledWith({
      kind: 'office_house_lease',
      brief: 'Thue van phong 12 thang voi Cong ty Minh Anh gia 25 trieu',
      language: 'vi',
    });
  });
});

describe('Slice 12b SignStarterGallery (#6668)', () => {
  it('renders all 9 Vietnamese SME starter templates in featured order with 44px install and customize actions', () => {
    const htmlVi = renderLocale(
      <SignStarterGallery onInstalled={vi.fn()} onCustomizeWithVy={vi.fn()} />,
      'vi',
    );

    for (const kind of SIGN_STARTER_TEMPLATE_KINDS) {
      expect(htmlVi).toContain(`data-testid="starter-card-${kind}"`);
      expect(htmlVi).toContain(`data-testid="starter-install-${kind}"`);
      expect(htmlVi).toContain(`data-testid="starter-customize-${kind}"`);
    }

    // Featured order: service_agreement -> office_house_lease -> nda_mutual -> acceptance_minutes -> liquidation_minutes -> freelancer_contract
    const idxService = htmlVi.indexOf('starter-card-service_agreement');
    const idxLease = htmlVi.indexOf('starter-card-office_house_lease');
    const idxNda = htmlVi.indexOf('starter-card-nda_mutual');
    const idxAccept = htmlVi.indexOf('starter-card-acceptance_minutes');
    const idxLiq = htmlVi.indexOf('starter-card-liquidation_minutes');
    const idxFree = htmlVi.indexOf('starter-card-freelancer_contract');
    const idxGoods = htmlVi.indexOf('starter-card-goods_purchase');
    const idxCoop = htmlVi.indexOf('starter-card-business_cooperation');
    const idxCombined = htmlVi.indexOf('starter-card-combined_acceptance_liquidation');
    expect(idxService).toBeLessThan(idxLease);
    expect(idxLease).toBeLessThan(idxNda);
    expect(idxNda).toBeLessThan(idxAccept);
    expect(idxAccept).toBeLessThan(idxLiq);
    expect(idxLiq).toBeLessThan(idxFree);
    expect(idxFree).toBeLessThan(idxGoods);
    expect(idxGoods).toBeLessThan(idxCoop);
    expect(idxCoop).toBeLessThan(idxCombined);

    expect(htmlVi).toContain('Hợp đồng dịch vụ');
    expect(htmlVi).toContain('Hợp đồng thuê văn phòng / nhà ở');
    expect(htmlVi).toContain('~2 phút');
    expect(htmlVi).toContain('Dùng ngay');
    expect(htmlVi).toContain('Với Vy');
    expect(htmlVi).toContain('max-md:min-h-11');

    // English locale check & limit=4 quick-start strip
    const htmlEnTop4 = renderLocale(
      <SignStarterGallery limit={4} compact onInstalled={vi.fn()} onCustomizeWithVy={vi.fn()} />,
      'en',
    );
    expect(htmlEnTop4).toContain('Service Agreement');
    expect(htmlEnTop4).toContain('Office &amp; House Lease Agreement');
    expect(htmlEnTop4).toContain('Use now');
    expect(htmlEnTop4).toContain('With Vy');
    expect(htmlEnTop4).toContain('~2 min');
    expect(htmlEnTop4).not.toContain('starter-card-liquidation_minutes');
    expect(htmlEnTop4).not.toContain('starter-card-freelancer_contract');
  });
});

describe('Slice 12b ContractDrafterDialog Vy brief pre-fill (#6668)', () => {
  it('renders office_house_lease initialKind, Vy 1-sentence brief section, deterministic fallback, CRM picker, and paired labels', () => {
    const html = renderLocale(
      <ContractDrafterDialog
        open={true}
        onOpenChange={vi.fn()}
        initialKind="office_house_lease"
        defaultPartyAName="Công ty TNHH Ludy"
        crmContacts={[
          { id: '01900000-0000-7000-8000-000000000501', name: 'Công ty Minh Anh', taxCode: '0312345678' },
        ]}
        onTemplateCreated={vi.fn()}
        onEnvelopeCreated={vi.fn()}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="drafter-category-bar"');
    expect(html).toContain('data-testid="drafter-category-all"');
    expect(html).toContain('data-testid="drafter-category-commercial"');
    expect(html).toContain('data-testid="drafter-category-internal_team"');
    expect(html).toContain('Nội bộ nhân sự');
    expect(html).toContain('Đề nghị tạm ứng / thanh toán nội bộ');
    expect(html).toContain('Biên bản bàn giao tài sản &amp; thiết bị nhân viên');
    expect(html).toContain('Cam kết bảo mật thông tin nhân sự');
    expect(html).toContain('Xác nhận đã đọc &amp; tuân thủ Nội quy công ty');
    expect(html).toContain('Giấy ủy quyền ký duyệt nội bộ có thời hạn');
    expect(html).toContain('data-testid="drafter-vy-brief-section"');
    expect(html).toContain('data-testid="drafter-vy-brief-input"');
    expect(html).toContain('data-testid="drafter-vy-prefill-btn"');
    expect(html).toContain('data-testid="drafter-deterministic-prefill-btn"');
    expect(html).toContain('data-testid="drafter-crm-contact-select"');
    expect(html).toContain('Công ty Minh Anh (0312345678)');
    expect(html).toContain('value="office_house_lease" selected=""');
    expect(html).toContain('Hợp đồng thuê văn phòng / nhà ở');
    assertPairedLabels(html);
  });
});

describe('Slice 12b SignCeremonyReadyView mobile bottom dock & SignaturePadModal sheet (#6668)', () => {
  const BASE_FIELDS = [
    {
      id: 'field-sig-1',
      fieldType: 'signature' as const,
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.7,
      wNorm: 0.25,
      hNorm: 0.08,
      label: 'Chữ ký Bên B',
      required: true,
    },
    {
      id: 'field-text-1',
      fieldType: 'text' as const,
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.55,
      wNorm: 0.3,
      hNorm: 0.05,
      label: 'Họ tên',
      required: true,
    },
  ];

  const renderCeremony = (overrides: {
    signerRole?: 'signer' | 'approver';
    fields?: typeof BASE_FIELDS;
    answers?: Record<string, { signaturePngDataUrl?: string; valueText?: string }>;
    consentChecked?: boolean;
    canSubmit?: boolean;
  }) =>
    renderLocale(
      <SignCeremonyReadyView
        viewState={{
          state: 'ready',
          orgName: 'Công ty Sao Mai',
          title: 'Hợp đồng dịch vụ #12B',
          message: null,
          signerName: 'Nguyễn Văn B',
          roleLabel: 'Bên B',
          signerRole: overrides.signerRole ?? 'signer',
          expiresAt: '2027-01-10T00:00:00.000Z',
          pageCount: 1,
          fields: overrides.fields ?? BASE_FIELDS,
        }}
        pdfBytes={null}
        loadingPdf={false}
        pdfError={null}
        viewerRenderError={null}
        pageNumber={1}
        scale={1}
        answers={overrides.answers ?? {}}
        consentChecked={overrides.consentChecked ?? false}
        canSubmit={overrides.canSubmit ?? false}
        submitting={false}
        submitError={null}
        declineOpen={false}
        declineReason=""
        declining={false}
        declineError={null}
        padFieldId={null}
        onPageChange={() => {}}
        onScaleChange={() => {}}
        onRenderStatusChange={() => {}}
        onJumpToNext={() => {}}
        onOpenPad={() => {}}
        onUpdateAnswer={() => {}}
        onConsentChange={() => {}}
        onSubmit={() => {}}
        onDeclineOpenChange={() => {}}
        onDeclineReasonChange={() => {}}
        onDeclineSubmit={() => {}}
      />,
      'vi',
    );

  it('shows progressbar and Next field CTA while required fields remain, then switches to Finish CTA without bypassing consent', () => {
    const partialHtml = renderCeremony({
      answers: { 'field-text-1': { valueText: 'Nguyễn Văn B' } },
      consentChecked: false,
      canSubmit: false,
    });

    expect(partialHtml).toContain('pb-[calc(9.5rem+env(safe-area-inset-bottom))] sm:pb-8');
    expect(partialHtml).toContain('data-testid="ceremony-mobile-dock"');
    expect(partialHtml).toContain('fixed inset-x-0 bottom-0 z-40');
    expect(partialHtml).toContain('sm:hidden');
    expect(partialHtml).toContain('role="progressbar"');
    expect(partialHtml).toContain('aria-valuenow="1"');
    expect(partialHtml).toContain('aria-valuemax="2"');
    expect(partialHtml).toContain('Đã điền 1/2');
    expect(partialHtml).toContain('data-testid="ceremony-mobile-next-btn"');
    expect(partialHtml).toContain('Trường tiếp theo (còn 1)');
    expect(partialHtml).not.toContain('data-testid="ceremony-mobile-finish-btn"');

    const completedFieldsNoConsentHtml = renderCeremony({
      answers: {
        'field-text-1': { valueText: 'Nguyễn Văn B' },
        'field-sig-1': { signaturePngDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
      },
      consentChecked: false,
      canSubmit: false,
    });

    expect(completedFieldsNoConsentHtml).toContain('aria-valuenow="2"');
    expect(completedFieldsNoConsentHtml).toContain('Đã điền 2/2');
    expect(completedFieldsNoConsentHtml).toContain('data-testid="ceremony-mobile-finish-btn"');
    expect(completedFieldsNoConsentHtml).not.toContain('data-testid="ceremony-mobile-next-btn"');
    // Main submit button remains disabled until human consent checkbox is checked.
    expect(completedFieldsNoConsentHtml).toMatch(/disabled=""[^>]*data-testid="ceremony-submit-btn"/);

    // Approver-only ceremony omits signer mobile field dock.
    const approverHtml = renderCeremony({
      signerRole: 'approver',
      fields: [],
    });
    expect(approverHtml).not.toContain('data-testid="ceremony-mobile-dock"');
  });

  it('renders SignaturePadModal with mobile bottom sheet anchoring and 44px touch targets', () => {
    const padHtml = renderLocale(
      <SignaturePadModal
        open={true}
        defaultName="Nguyễn Văn B"
        onOpenChange={vi.fn()}
        onConfirm={vi.fn()}
      />,
      'vi',
    );

    expect(padHtml).toContain('data-testid="signature-pad-dialog"');
    expect(padHtml).toContain('max-sm:fixed');
    expect(padHtml).toContain('max-sm:inset-x-0');
    expect(padHtml).toContain('max-sm:bottom-0');
    expect(padHtml).toContain('max-sm:rounded-b-none');
    expect(padHtml).toContain('data-testid="signature-draw-canvas"');
    expect(padHtml).toContain('min-h-11');
  });
});

describe('Slice 12b VI/EN i18n parity (#6668)', () => {
  it('maintains 100% key parity and zero em dashes in English copy', () => {
    const enStarter = en.sign.starterGallery;
    const viStarter = viCatalog.sign.starterGallery;
    expect(Object.keys(enStarter).sort()).toEqual(Object.keys(viStarter).sort());
    for (const val of Object.values(enStarter)) {
      expect(val).not.toContain('\u2014');
    }

    const drafterKeys = [
      'vyBriefHeading',
      'vyBriefHint',
      'vyBriefLabel',
      'vyBriefPlaceholder',
      'crmContactLabel',
      'crmContactNone',
      'vyPrefillButton',
      'vyPrefillingButton',
      'deterministicPrefillButton',
      'vyPrefillAppliedNotice',
      'vyPrefillAiOffNotice',
    ] as const;
    for (const key of drafterKeys) {
      expect(typeof en.sign.drafter[key]).toBe('string');
      expect(typeof viCatalog.sign.drafter[key]).toBe('string');
      expect(en.sign.drafter[key]).not.toContain('\u2014');
    }

    const ceremonyKeys = ['mobileDockCounter', 'mobileDockProgressAria', 'mobileDockNextField'] as const;
    for (const key of ceremonyKeys) {
      expect(typeof en.sign.ceremony[key]).toBe('string');
      expect(typeof viCatalog.sign.ceremony[key]).toBe('string');
      expect(en.sign.ceremony[key]).not.toContain('\u2014');
    }
  });
});
