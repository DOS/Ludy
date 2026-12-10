// SPDX-License-Identifier: AGPL-3.0-only
// SSR & client contract tests for eSign Wave 7 / Slice 39 zero-login customer status portal (#7962).
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { publicSignApi } from '../src/lib/sign-api.ts';

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ children }: { children?: unknown }) => <>{children as never}</>,
  DialogContent: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  DialogDescription: ({ children }: { children?: unknown }) => <p>{children as never}</p>,
  DialogFooter: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  DialogHeader: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  DialogTitle: ({ children }: { children?: unknown }) => <h2>{children as never}</h2>,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => path,
  API_BASE: '',
}));

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: {},
  client: {},
  clientForOrg: () => ({}),
  orglessClient: {},
  getCurrentOrg: () => 'demo',
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
  apiFetch: vi.fn(),
  fetchFile: vi.fn(),
  uploadFiles: vi.fn(),
}));

const { SignCustomerStatusPortalCard } = await import('../src/routes/sign-ceremony.tsx');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderPortal(node: React.ReactElement, locale: 'vi' | 'en' = 'vi') {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('eSign Slice 39 zero-login customer status portal UI (#7962)', () => {
  it('renders sealed status, 1-click download buttons with 44px touch targets, and safe signer progress in Vietnamese', () => {
    const html = renderPortal(
      <SignCustomerStatusPortalCard
        token="sign-portal-token-1234567890"
        view={{
          state: 'already_completed',
          orgName: 'Cong ty TNHH Demo',
          title: 'Hop dong thiet ke website',
          status: 'completed',
          signerRole: 'signer',
          completedAt: '2026-12-10T08:30:00.000Z',
          hasSealedPdf: true,
          hasCertificate: true,
          signers: [
            {
              name: 'Nguyen Van A',
              roleLabel: 'Ben A',
              signerRole: 'signer',
              routingOrder: 1,
              status: 'signed',
              signedAt: '2026-12-10T08:15:00.000Z',
            },
            {
              name: 'Tran Thi B',
              roleLabel: 'Ben B',
              signerRole: 'signer',
              routingOrder: 2,
              status: 'signed',
              signedAt: '2026-12-10T08:30:00.000Z',
            },
          ],
          deposit: null,
        }}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="portal-status-badge"');
    expect(html).toContain('Đã hoàn tất &amp; niêm phong');
    expect(html).toContain('data-testid="portal-download-sealed-btn"');
    expect(html).toContain('Tải bản PDF đã niêm phong');
    expect(html).toContain('data-testid="portal-download-certificate-btn"');
    expect(html).toContain('Tải chứng thư ký điện tử');
    expect(html).toContain('min-h-11');
    expect(html).toContain('data-testid="portal-signers-progress"');
    expect(html).toContain('2/2 đã ký');
    expect(html).toContain('Nguyen Van A');
    expect(html).toContain('Tran Thi B');
    expect(html).toContain('data-testid="portal-completed-at"');
  });

  it('renders sealing pending notice when completed but sealed files are not ready yet', () => {
    const html = renderPortal(
      <SignCustomerStatusPortalCard
        token="sign-portal-token-1234567890"
        view={{
          state: 'already_completed',
          title: 'Hop dong dich vu',
          status: 'completed',
          signerRole: 'signer',
          hasSealedPdf: false,
          hasCertificate: false,
          deposit: null,
        }}
      />,
      'en',
    );

    expect(html).toContain('All parties signed');
    expect(html).toContain('data-testid="portal-sealing-pending"');
    expect(html).not.toContain('data-testid="portal-download-sealed-btn"');
  });

  it('renders in-progress status with partial signer progress when waiting for remaining signers', () => {
    const html = renderPortal(
      <SignCustomerStatusPortalCard
        token="sign-portal-token-1234567890"
        view={{
          state: 'already_completed',
          title: 'Hop dong cung cap',
          status: 'in_progress',
          signerRole: 'signer',
          hasSealedPdf: false,
          hasCertificate: false,
          signers: [
            {
              name: 'Le Minh C',
              roleLabel: 'Customer',
              signerRole: 'signer',
              routingOrder: 1,
              status: 'signed',
              signedAt: '2026-12-10T08:00:00.000Z',
            },
            {
              name: 'Pham Anh D',
              roleLabel: 'Director',
              signerRole: 'approver',
              routingOrder: 2,
              status: 'pending',
              signedAt: null,
            },
          ],
          deposit: null,
        }}
      />,
      'en',
    );

    expect(html).toContain('Waiting for remaining signers');
    expect(html).toContain('1/2 signed');
    expect(html).toContain('Awaiting signature');
    expect(html).not.toContain('data-testid="portal-downloads-section"');
  });

  it('posts artifact type to /api/sign/pdf when downloading sealed or certificate PDF', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const fetchMock = vi.fn(async () => new Response(pdfBytes, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const out = await publicSignApi.downloadArtifact('dummy-test-token', 'sealed');
    expect(Array.from(out)).toEqual([0x25, 0x50, 0x44, 0x46]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/sign/pdf');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      token: 'dummy-test-token',
      artifact: 'sealed',
    });
  });

  it('normalizes portal fields on already_completed view response', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            state: 'already_completed',
            orgName: 'Ludy SME',
            title: 'Hop dong 2026',
            status: 'completed',
            signerRole: 'signer',
            completedAt: '2026-12-10T09:00:00.000Z',
            hasSealedPdf: true,
            hasCertificate: true,
            signers: [
              {
                name: 'Nguyen Van A',
                roleLabel: 'Ben A',
                signerRole: 'signer',
                routingOrder: 1,
                status: 'signed',
                signedAt: '2026-12-10T09:00:00.000Z',
              },
            ],
            deposit: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const view = await publicSignApi.view('dummy-test-token');
    expect(view.state).toBe('already_completed');
    if (view.state === 'already_completed') {
      expect(view.hasSealedPdf).toBe(true);
      expect(view.hasCertificate).toBe(true);
      expect(view.completedAt).toBe('2026-12-10T09:00:00.000Z');
      expect(view.signers).toHaveLength(1);
      expect(view.signers?.[0]?.name).toBe('Nguyen Van A');
    }
  });
});
