// SPDX-License-Identifier: AGPL-3.0-only
// Component, utility, API wrapper, and i18n tests for eSign Slice 14b (#6956):
// - prepareSignCaptureFile PDF passthrough & Node/non-browser fallback
// - signApi.getInPersonStatus & runKycDeterministic(idQrOrText)
// - SignCounterQrDialog live stage pills, uploaded attachment summary, jump-to-KYC, and next-signer handoff
// - SignCeremonyReadyView mobile rear-camera capture="environment" input, thumbnail preview, and retake CTA
// - EnvelopeKycCard Vision AiActionButton, deterministic CCCD QR/text input, masked last-4 ID digits, and human confirm
// - VI/EN i18n parity and zero em/en dashes in English copy
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { prepareSignCaptureFile } from '../src/lib/sign-image-capture.ts';

const routerState = vi.hoisted(() => ({
  slug: 'acme',
  id: '01900000-0000-7000-8000-000000000014',
}));

const clientMocks = vi.hoisted(() => ({
  startInPerson: vi.fn(),
  inPersonStatus: vi.fn(),
  runKycDeterministic: vi.fn(),
  listKyc: vi.fn(),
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
        signer: {
          start_in_person: clientMocks.startInPerson,
          in_person_status: clientMocks.inPersonStatus,
        },
        kyc: {
          list: clientMocks.listKyc,
          run_deterministic: clientMocks.runKycDeterministic,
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
const { SignCounterQrDialog } = await import('../src/components/sign/sign-counter-qr-dialog.tsx');
const { EnvelopeKycCard } = await import('../src/components/sign/envelope-kyc-card.tsx');
const { SignCeremonyReadyView } = await import('../src/routes/sign-ceremony.tsx');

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

describe('Slice 14b prepareSignCaptureFile (#6956)', () => {
  it('returns PDF files untouched', async () => {
    const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'hop-dong.pdf', {
      type: 'application/pdf',
    });
    const out = await prepareSignCaptureFile(pdf);
    expect(out).toBe(pdf);
  });

  it('gracefully falls back to the original image when running outside a browser (no document)', async () => {
    const jpg = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'cccd-front.jpg', {
      type: 'image/jpeg',
    });
    const out = await prepareSignCaptureFile(jpg);
    expect(out).toBe(jpg);
  });
});

describe('Slice 14b signApi wrappers (#6956)', () => {
  it('delegates getInPersonStatus and runKycDeterministic with idQrOrText', async () => {
    const envId = '01900000-0000-7000-8000-000000000101';
    const signerId = '01900000-0000-7000-8000-000000000102';
    const fieldId = '01900000-0000-7000-8000-000000000103';

    clientMocks.inPersonStatus.mockResolvedValueOnce({
      envelopeId: envId,
      envelopeStatus: 'in_progress',
      signerId,
      signerName: 'Nguyen Van Counter',
      signerStatus: 'viewed',
      viewedAt: '2026-12-06T10:00:00Z',
      signedAt: null,
      activeInPersonExpiresAt: '2026-12-06T10:15:00Z',
      uploadedAttachments: [],
      nextDueSigner: null,
    });
    clientMocks.runKycDeterministic.mockResolvedValueOnce({ status: 'needs_review' });

    const status = await signApi.getInPersonStatus(envId, signerId);
    expect(status.signerStatus).toBe('viewed');
    expect(clientMocks.inPersonStatus).toHaveBeenCalledWith({ envelopeId: envId, signerId });

    await signApi.runKycDeterministic({
      envelopeId: envId,
      fieldId,
      expectedEntityName: 'Nguyen Van Counter',
      idQrOrText: '079200012345||NGUYEN VAN COUNTER|01011990|Nam',
    });
    expect(clientMocks.runKycDeterministic).toHaveBeenCalledWith(
      expect.objectContaining({
        envelopeId: envId,
        fieldId,
        idQrOrText: '079200012345||NGUYEN VAN COUNTER|01011990|Nam',
      }),
    );
  });
});

describe('Slice 14b SignCounterQrDialog (#6956)', () => {
  it('renders live stage pills, uploaded attachment summary, jump-to-KYC, and next-signer handoff', () => {
    const envId = '01900000-0000-7000-8000-000000000201';
    const signerId = '01900000-0000-7000-8000-000000000202';
    const nextSignerId = '01900000-0000-7000-8000-000000000203';
    const fieldId = '01900000-0000-7000-8000-000000000204';
    const qc = new QueryClient();
    qc.setQueryData(['sign', 'in-person-status', envId, signerId], {
      envelopeId: envId,
      envelopeStatus: 'in_progress',
      signerId,
      signerName: 'Tran Thi A',
      signerStatus: 'signed',
      viewedAt: '2026-12-06T10:01:00Z',
      signedAt: '2026-12-06T10:03:00Z',
      activeInPersonExpiresAt: null,
      uploadedAttachments: [
        {
          fieldId,
          label: 'Ảnh CCCD / Giấy tờ tùy thân',
          filename: 'cccd-tran-thi-a.jpg',
          contentType: 'image/jpeg',
          sha256: 'a'.repeat(64),
          kycStatus: 'needs_review',
        },
      ],
      nextDueSigner: {
        id: nextSignerId,
        name: 'Le Van B',
        roleLabel: 'Bên B',
      },
    });

    const html = renderLocale(
      <SignCounterQrDialog
        open
        onOpenChange={() => undefined}
        envelopeId={envId}
        envelopeTitle="Hợp đồng đặt cọc"
        initialSignerId={signerId}
        initialSignerName="Tran Thi A"
        onJumpToKyc={() => undefined}
      />,
      'vi',
      qc,
    );

    expect(html).toContain('data-testid="sign-counter-qr-dialog"');
    expect(html).toContain('data-testid="counter-qr-stage-waiting"');
    expect(html).toContain('data-testid="counter-qr-stage-opened"');
    expect(html).toContain('data-testid="counter-qr-stage-uploaded_id"');
    expect(html).toContain('data-testid="counter-qr-stage-signed"');
    expect(html).toContain('Đã ký xong!');
    expect(html).toContain('cccd-tran-thi-a.jpg');
    expect(html).toContain('aaaaaaaaaaaa...');
    expect(html).toContain('data-testid="counter-qr-jump-kyc-btn"');
    expect(html).toContain('data-testid="counter-qr-next-signer-btn"');
    expect(html).toContain('Le Van B');
  });
});

describe('Slice 14b SignCeremonyReadyView mobile camera ID capture (#6956)', () => {
  it('renders rear-camera capture="environment" input, thumbnail preview, and retake button', () => {
    const fieldId = '01900000-0000-7000-8000-000000000301';
    const html = renderLocale(
      <SignCeremonyReadyView
        viewState={{
          state: 'ready',
          orgName: 'Cửa hàng E2E',
          title: 'Biên bản bàn giao',
          message: null,
          signerName: 'Khách hàng A',
          roleLabel: 'Bên nhận',
          signerRole: 'signer',
          expiresAt: '2026-12-07T10:00:00Z',
          pageCount: 1,
          inPerson: true,
          fields: [
            {
              id: fieldId,
              fieldType: 'attachment',
              pageNumber: 1,
              xNorm: 0.1,
              yNorm: 0.7,
              wNorm: 0.3,
              hNorm: 0.08,
              label: 'Ảnh CCCD / Giấy tờ tùy thân',
              required: true,
            },
          ],
        }}
        pdfBytes={null}
        loadingPdf={false}
        pdfError={null}
        viewerRenderError={null}
        pageNumber={1}
        scale={1}
        answers={{
          [fieldId]: {
            attachment: {
              fileId: '01900000-0000-7000-8000-000000000302',
              filename: 'cccd.jpg',
              contentType: 'image/jpeg',
              sizeBytes: 12345,
              sha256: 'b'.repeat(64),
              uploadedAt: '2026-12-06T10:00:00Z',
            },
          },
        }}
        attachmentPreviews={{ [fieldId]: 'blob:https://ludy.test/cccd-preview' }}
        consentChecked={false}
        submitting={false}
        submitError={null}
        declineOpen={false}
        declineReason=""
        declining={false}
        declineError={null}
        padFieldId={null}
        onPageChange={() => undefined}
        onScaleChange={() => undefined}
        onRenderStatusChange={() => undefined}
        onJumpToNext={() => undefined}
        onOpenPad={() => undefined}
        onUpdateAnswer={() => undefined}
        onConsentChange={() => undefined}
        onSubmit={() => undefined}
        onDeclineOpenChange={() => undefined}
        onDeclineReasonChange={() => undefined}
        onDeclineSubmit={() => undefined}
        canSubmit={false}
      />,
      'vi',
    );

    expect(html).toContain(`data-testid="ceremony-attachment-camera-input-${fieldId}"`);
    expect(html).toContain('accept="image/jpeg,image/png"');
    expect(html).toContain('capture="environment"');
    expect(html).toContain(`data-testid="ceremony-attachment-camera-btn-${fieldId}"`);
    expect(html).toContain('Chụp lại / Thay ảnh');
    expect(html).toContain(`data-testid="ceremony-attachment-preview-${fieldId}"`);
    expect(html).toContain('blob:https://ludy.test/cccd-preview');
  });
});

describe('Slice 14b EnvelopeKycCard image Vision & deterministic CCCD QR (#6956)', () => {
  it('renders Vision Vy button, deterministic CCCD QR input, masked last-4 ID digits, and human confirm buttons', () => {
    const envId = '01900000-0000-7000-8000-000000000401';
    const fieldId = '01900000-0000-7000-8000-000000000402';
    const qc = new QueryClient();
    qc.setQueryData(['sign', 'kyc', envId], {
      envelopeId: envId,
      canWrite: true,
      items: [
        {
          fieldId,
          signerId: '01900000-0000-7000-8000-000000000403',
          signerName: 'Nguyen Van A',
          signerEmail: null,
          signerRoleLabel: 'Khách hàng',
          fieldLabel: 'Ảnh CCCD / Giấy tờ tùy thân',
          fileId: '01900000-0000-7000-8000-000000000404',
          filename: 'cccd-front.jpg',
          contentType: 'image/jpeg',
          sizeBytes: 42000,
          fileSha256: 'c'.repeat(64),
          filledAt: '2026-12-06T10:00:00Z',
          obligationCounterpartyName: null,
          check: {
            id: '01900000-0000-7000-8000-000000000405',
            envelopeId: envId,
            fieldId,
            fileId: '01900000-0000-7000-8000-000000000404',
            fileSha256: 'c'.repeat(64),
            status: 'needs_review',
            mode: 'ai_vy',
            findings: {
              documentKind: 'id_card',
              expectedEntityName: null,
              expectedTaxCode: null,
              extractedTaxCodes: [],
              extractedNationalIds: [],
              extractedTextPreview: null,
              extractedSignerName: 'NGUYEN VAN A',
              maskedIdNumber: '********6789',
              deterministicChecks: [],
              aiProposal: {
                suggestedStatus: 'needs_review',
                summaryNote: 'Tên trên ảnh CCCD khớp người ký.',
                findings: [
                  {
                    category: 'national_id',
                    assessment: 'match',
                    pageNumber: 1,
                    quoteExcerpt: '********6789',
                    explanation: '4 số cuối CCCD rõ nét, cần nhân viên xác nhận.',
                  },
                ],
              },
              manualNote: null,
            },
            checkedBy: null,
            checkedAt: null,
            createdAt: '2026-12-06T10:00:00Z',
            updatedAt: '2026-12-06T10:00:00Z',
          },
        },
      ],
    });

    const html = renderLocale(
      <EnvelopeKycCard envelopeId={envId} hasUploadedAttachments onDownloadAttachment={() => undefined} />,
      'vi',
      qc,
    );

    expect(html).toContain(`data-testid="sign-kyc-analyze-vy-${fieldId}"`);
    expect(html).toContain('Vy kiểm tra ảnh CCCD');
    expect(html).toContain('Đề xuất');
    expect(html).toContain(`data-testid="sign-kyc-id-qr-input-${fieldId}"`);
    expect(html).toContain(`data-testid="sign-kyc-masked-id-${fieldId}"`);
    expect(html).toContain('********6789');
    expect(html).toContain(`data-testid="sign-kyc-confirm-matched-${fieldId}"`);
    expect(html).toContain(`data-testid="sign-kyc-confirm-mismatch-${fieldId}"`);
  });
});

describe('Slice 14b i18n parity & English dash guard (#6956)', () => {
  it('keeps counterQr and new Slice 14b keys in sync between vi and en with zero em/en dashes in English', () => {
    const enCounterQr = en.sign.counterQr;
    const viCounterQr = viCatalog.sign.counterQr;
    expect(Object.keys(enCounterQr).sort()).toEqual(Object.keys(viCounterQr).sort());
    expect(Object.keys(enCounterQr.stages).sort()).toEqual(Object.keys(viCounterQr.stages).sort());

    const enStrings = [
      en.sign.actions.counterQr,
      en.sign.fields.quickAddIdPhoto,
      en.sign.fields.attachmentPresets.idPhotoQuickLabel,
      en.sign.ceremony.attachmentCameraButton,
      en.sign.ceremony.attachmentRetakeButton,
      en.sign.ceremony.attachmentPickFileButton,
      en.sign.kyc.analyzeVyImageButton,
      en.sign.kyc.idQrOrTextLabel,
      en.sign.kyc.idQrOrTextPlaceholder,
      en.sign.kyc.extractedSignerNameLabel,
      en.sign.kyc.maskedIdLabel,
      ...(Object.values(enCounterQr) as unknown[]).filter((v): v is string => typeof v === 'string'),
      ...Object.values(enCounterQr.stages),
    ];
    for (const s of enStrings) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
