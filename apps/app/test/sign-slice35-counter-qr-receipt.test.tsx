// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for eSign Wave 6 Package R / Slice 35 (#7880):
//   - Auto-rotating Counter QR (5-min TTL) gating: never revokes once customer opened/completed, capped at 6 rotations
//   - Bounded post-seal polling after signerStatus === 'signed' until envelopeStatus === 'completed' & certificateCode ready
//   - Inline Post-Seal Verification QR Zalo receipt rendering inside SignCounterQrDialog (non-confidential only)
//   - Confidentiality exclusion for hr_contract and meeting_minutes
//   - VI/EN i18n parity and zero em/en dashes in English copy
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignInPersonStatusOutput } from '../src/lib/sign-api.ts';

const clientMocks = vi.hoisted(() => ({
  startInPerson: vi.fn(),
  inPersonStatus: vi.fn(),
}));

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
  return {
    orpc: {},
    queryClient: new QC(),
    client: {
      sign: {
        signer: {
          start_in_person: clientMocks.startInPerson,
          in_person_status: clientMocks.inPersonStatus,
        },
      },
    },
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const {
  COUNTER_QR_AUTO_ROTATE_LEAD_MS,
  COUNTER_QR_AUTO_ROTATE_MAX,
  COUNTER_QR_SEAL_POLL_MAX_ATTEMPTS,
  SignCounterQrDialog,
  canShowCounterQrVerifyReceipt,
  shouldAutoRotateCounterQr,
  shouldContinueCounterQrPolling,
} = await import('../src/components/sign/sign-counter-qr-dialog.tsx');

const ENV_ID = '01900000-0000-7000-8000-000000007880';
const SIGNER_ID = '01900000-0000-7000-8000-000000007881';

function makeStatus(overrides: Partial<SignInPersonStatusOutput> = {}): SignInPersonStatusOutput {
  return {
    envelopeId: ENV_ID,
    envelopeStatus: 'sent',
    sealStatus: null,
    certificateCode: null,
    sourceKind: 'standalone',
    signerId: SIGNER_ID,
    signerName: 'Nguyễn Minh Quân',
    signerStatus: 'pending',
    viewedAt: null,
    signedAt: null,
    activeInPersonExpiresAt: '2026-12-10T10:05:00.000Z',
    uploadedAttachments: [],
    nextDueSigner: null,
    ...overrides,
  };
}

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi', qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('Slice 35: Auto-rotating Counter QR gating (#7880)', () => {
  const baseInput = {
    autoRotate: true,
    hasOpened: false,
    isCompleted: false,
    isTerminal: false,
    minting: false,
    hasMintError: false,
    autoRotateCount: 0,
    remainingMs: COUNTER_QR_AUTO_ROTATE_LEAD_MS,
  };

  it('triggers rotation at T-10s/expiry only when enabled, unopened, uncompleted, and below max 6 cap', () => {
    expect(shouldAutoRotateCounterQr(baseInput)).toBe(true);
    expect(shouldAutoRotateCounterQr({ ...baseInput, remainingMs: 0 })).toBe(true);
    expect(shouldAutoRotateCounterQr({ ...baseInput, remainingMs: -500 })).toBe(true);
    expect(shouldAutoRotateCounterQr({ ...baseInput, autoRotateCount: COUNTER_QR_AUTO_ROTATE_MAX - 1 })).toBe(true);

    // Not yet within T-10s lead window.
    expect(shouldAutoRotateCounterQr({ ...baseInput, remainingMs: COUNTER_QR_AUTO_ROTATE_LEAD_MS + 1 })).toBe(false);
    expect(shouldAutoRotateCounterQr({ ...baseInput, remainingMs: null })).toBe(false);

    // Disabled by user.
    expect(shouldAutoRotateCounterQr({ ...baseInput, autoRotate: false })).toBe(false);
  });

  it('never revokes an active session after customer opened or signed, and enforces max 6 rotation cap', () => {
    expect(shouldAutoRotateCounterQr({ ...baseInput, hasOpened: true })).toBe(false);
    expect(shouldAutoRotateCounterQr({ ...baseInput, isCompleted: true })).toBe(false);
    expect(shouldAutoRotateCounterQr({ ...baseInput, isTerminal: true })).toBe(false);
    expect(shouldAutoRotateCounterQr({ ...baseInput, minting: true })).toBe(false);
    expect(shouldAutoRotateCounterQr({ ...baseInput, hasMintError: true })).toBe(false);
    expect(shouldAutoRotateCounterQr({ ...baseInput, autoRotateCount: COUNTER_QR_AUTO_ROTATE_MAX })).toBe(false);
    expect(shouldAutoRotateCounterQr({ ...baseInput, autoRotateCount: COUNTER_QR_AUTO_ROTATE_MAX + 2 })).toBe(false);
  });
});

describe('Slice 35: Bounded post-seal polling & confidentiality gating (#7880)', () => {
  it('keeps polling briefly after signerStatus === signed until sealed certificateCode arrives, with bounded cap', () => {
    // Still pending / viewed -> keep polling.
    expect(shouldContinueCounterQrPolling(makeStatus({ signerStatus: 'pending' }), 0)).toBe(true);
    expect(shouldContinueCounterQrPolling(makeStatus({ signerStatus: 'viewed' }), 0)).toBe(true);

    // Signed, envelope completed, waiting for seal worker -> keep polling while under attempt cap.
    const sealingStatus = makeStatus({
      envelopeStatus: 'completed',
      signerStatus: 'signed',
      sealStatus: 'pending',
      certificateCode: null,
    });
    expect(shouldContinueCounterQrPolling(sealingStatus, 0)).toBe(true);
    expect(shouldContinueCounterQrPolling(sealingStatus, COUNTER_QR_SEAL_POLL_MAX_ATTEMPTS - 1)).toBe(true);
    expect(shouldContinueCounterQrPolling(sealingStatus, COUNTER_QR_SEAL_POLL_MAX_ATTEMPTS)).toBe(false);

    // Sealed + certificateCode ready -> stop polling cleanly.
    const sealedStatus = makeStatus({
      envelopeStatus: 'completed',
      signerStatus: 'signed',
      sealStatus: 'sealed',
      certificateCode: 'CS-7880-ABCD',
    });
    expect(shouldContinueCounterQrPolling(sealedStatus, 1)).toBe(false);

    // Another signer still pending -> stop polling for seal receipt.
    expect(
      shouldContinueCounterQrPolling(
        makeStatus({
          envelopeStatus: 'in_progress',
          signerStatus: 'signed',
          nextDueSigner: { id: '01900000-0000-7000-8000-000000007882', name: 'Bên B', roleLabel: 'Bên B' },
        }),
        0,
      ),
    ).toBe(false);

    // Seal failed or confidential sourceKind or terminal declined -> stop polling.
    expect(shouldContinueCounterQrPolling(makeStatus({ signerStatus: 'signed', sealStatus: 'failed' }), 0)).toBe(false);
    expect(
      shouldContinueCounterQrPolling(makeStatus({ signerStatus: 'signed', sourceKind: 'hr_contract' }), 0),
    ).toBe(false);
    expect(
      shouldContinueCounterQrPolling(makeStatus({ signerStatus: 'signed', sourceKind: 'meeting_minutes' }), 0),
    ).toBe(false);
    expect(shouldContinueCounterQrPolling(makeStatus({ signerStatus: 'declined' }), 0)).toBe(false);
  });

  it('allows Post-Seal Verification QR receipt for standalone/commercial envelopes and blocks confidential kinds', () => {
    expect(
      canShowCounterQrVerifyReceipt(
        makeStatus({
          envelopeStatus: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'CS-7880-ABCD',
          sourceKind: 'standalone',
        }),
      ),
    ).toBe(true);

    expect(
      canShowCounterQrVerifyReceipt(
        makeStatus({
          envelopeStatus: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'CS-7880-ABCD',
          sourceKind: 'hr_contract',
        }),
      ),
    ).toBe(false);

    expect(
      canShowCounterQrVerifyReceipt(
        makeStatus({
          envelopeStatus: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'CS-7880-ABCD',
          sourceKind: 'meeting_minutes',
        }),
      ),
    ).toBe(false);

    expect(
      canShowCounterQrVerifyReceipt(
        makeStatus({
          envelopeStatus: 'in_progress',
          sealStatus: null,
          certificateCode: 'CS-7880-ABCD',
          sourceKind: 'standalone',
        }),
      ),
    ).toBe(false);
  });
});

describe('Slice 35: SignCounterQrDialog SSR rendering (#7880)', () => {
  it('renders Auto-rotate QR (5 min) toggle with 44px target and status/paused hints', () => {
    const qcWaiting = new QueryClient();
    qcWaiting.setQueryData(['sign', 'in-person-status', ENV_ID, SIGNER_ID], makeStatus());
    const waitingHtml = renderLocale(
      <SignCounterQrDialog
        open
        onOpenChange={() => undefined}
        envelopeId={ENV_ID}
        envelopeTitle="Hợp đồng dịch vụ 35"
        initialSignerId={SIGNER_ID}
        initialSignerName="Nguyễn Minh Quân"
        initialAutoRotate={true}
      />,
      'vi',
      qcWaiting,
    );

    expect(waitingHtml).toContain('data-testid="counter-qr-auto-rotate-toggle"');
    expect(waitingHtml).toContain('min-h-11 min-w-11');
    expect(waitingHtml).toContain('data-testid="counter-qr-auto-rotate-status"');
    expect(waitingHtml).toContain('(0/6)');

    const qcOpened = new QueryClient();
    qcOpened.setQueryData(
      ['sign', 'in-person-status', ENV_ID, SIGNER_ID],
      makeStatus({ signerStatus: 'viewed', viewedAt: '2026-12-10T10:01:00.000Z' }),
    );
    const openedHtml = renderLocale(
      <SignCounterQrDialog
        open
        onOpenChange={() => undefined}
        envelopeId={ENV_ID}
        envelopeTitle="Hợp đồng dịch vụ 35"
        initialSignerId={SIGNER_ID}
        initialSignerName="Nguyễn Minh Quân"
        initialAutoRotate={true}
      />,
      'en',
      qcOpened,
    );

    expect(openedHtml).toContain('data-testid="counter-qr-auto-rotate-paused"');
    expect(openedHtml).not.toContain('data-testid="counter-qr-auto-rotate-status"');
  });

  it('renders inline Post-Seal Verification QR Zalo receipt once sealed for non-confidential envelopes', () => {
    const qc = new QueryClient();
    qc.setQueryData(
      ['sign', 'in-person-status', ENV_ID, SIGNER_ID],
      makeStatus({
        envelopeStatus: 'completed',
        sealStatus: 'sealed',
        certificateCode: 'CS-7880-ABCD',
        sourceKind: 'standalone',
        signerStatus: 'signed',
        signedAt: '2026-12-10T10:03:00.000Z',
        activeInPersonExpiresAt: null,
      }),
    );

    const html = renderLocale(
      <SignCounterQrDialog
        open
        onOpenChange={() => undefined}
        envelopeId={ENV_ID}
        envelopeTitle="Hợp đồng dịch vụ 35"
        initialSignerId={SIGNER_ID}
        initialSignerName="Nguyễn Minh Quân"
      />,
      'vi',
      qc,
    );

    expect(html).toContain('data-testid="counter-qr-completed-alert"');
    expect(html).toContain('data-testid="counter-qr-verify-receipt"');
    expect(html).toContain('data-testid="counter-qr-verify-svg"');
    expect(html).toContain('data-testid="counter-qr-verify-code"');
    expect(html).toContain('CS-7880-ABCD');
    expect(html).toContain('data-testid="counter-qr-copy-zalo-receipt-btn"');
    expect(html).toContain('data-testid="counter-qr-copy-verify-link-btn"');
    expect(html).toContain('data-testid="counter-qr-download-verify-qr-btn"');
    expect(html).not.toContain('data-testid="counter-qr-sealing-wait"');
  });

  it('hides inline Post-Seal Verification QR receipt for confidential hr_contract and meeting_minutes envelopes', () => {
    for (const sourceKind of ['hr_contract', 'meeting_minutes'] as const) {
      const qc = new QueryClient();
      qc.setQueryData(
        ['sign', 'in-person-status', ENV_ID, SIGNER_ID],
        makeStatus({
          envelopeStatus: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'CS-7880-CONF',
          sourceKind,
          signerStatus: 'signed',
          signedAt: '2026-12-10T10:03:00.000Z',
          activeInPersonExpiresAt: null,
        }),
      );

      const html = renderLocale(
        <SignCounterQrDialog
          open
          onOpenChange={() => undefined}
          envelopeId={ENV_ID}
          envelopeTitle="Hồ sơ bảo mật"
          initialSignerId={SIGNER_ID}
          initialSignerName="Nguyễn Minh Quân"
        />,
        'vi',
        qc,
      );

      expect(html).toContain('data-testid="counter-qr-completed-alert"');
      expect(html).not.toContain('data-testid="counter-qr-verify-receipt"');
      expect(html).not.toContain('CS-7880-CONF');
    }
  });

  it('maintains VI/EN i18n parity and zero em/en dashes for Slice 35 counterQr keys', () => {
    expect(Object.keys(en.sign.counterQr).sort()).toEqual(Object.keys(viMessages.sign.counterQr).sort());
    for (const val of Object.values(en.sign.counterQr)) {
      if (typeof val === 'string') {
        expect(val).not.toMatch(/[\u2013\u2014]/);
        expect(val).not.toContain('Insert into');
      }
    }
  });
});
