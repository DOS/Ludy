// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and DOM interaction tests for eSign Wave 46A (Slice 149 / #12697):
//   - Printable A4/A5 desk standee QR poster HTML builder (1-page print CSS, zero overflow, zero script, XSS safe)
//   - Token-free fallback short link formatting (never prints dead /-/sign/d links or #<token> secrets)
//   - QrStandeePosterModal and DirectLinkCard SSR + interactive switching & print/download fallback tests
//   - VI/EN i18n parity, copy length <= 140 chars, zero em/en dashes
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { safeQrSvgPath } from '../src/lib/qr-svg.ts';
import type { SignTemplateDetail } from '../src/lib/sign-api.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ slug: 'acme' }),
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

vi.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'https://api.ludy.test',
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {
      ai: {
        meter: {
          queryOptions: (options?: { input?: unknown }) => ({
            queryKey: ['ai', 'meter', options?.input],
            queryFn: async () => undefined,
          }),
        },
      },
    },
    queryClient: new QC(),
    client: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

const { createRoot } = await import('react-dom/client');
const {
  QrStandeePosterModal,
  buildQrStandeePosterHtml,
  formatStandeeFallbackLink,
  getStandeePosterInstructions,
} = await import('../src/components/sign/qr-standee-poster-modal.tsx');
const { DirectLinkCard } = await import('../src/routes/sign-templates.tsx');

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"')) continue;
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

function byTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function makeTemplateDetail(overrides: Partial<SignTemplateDetail> = {}): SignTemplateDetail {
  return {
    template: {
      id: '01900000-0000-7000-8000-000000000149',
      title: 'Phiếu cam kết dịch vụ spa',
      description: 'Mẫu tự ký tại quầy lễ tân',
      routingMode: 'parallel',
      status: 'active',
      inspectStatus: 'passed',
      fileId: '01900000-0000-7000-8000-000000000150',
      pageCount: 1,
      mergeVariables: [],
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
    },
    roles: [
      {
        id: '01900000-0000-7000-8000-000000000151',
        roleKey: 'signer_1',
        label: 'Khách hàng',
        kind: 'signer',
        routingOrder: 1,
      },
    ],
    fields: [],
    directLink: {
      enabled: true,
      requireEmailOtp: false,
      listedOnPublicHub: true,
      intakeSchema: null,
    },
    ...overrides,
  } as SignTemplateDetail;
}

describe('formatStandeeFallbackLink & getStandeePosterInstructions', () => {
  it('returns empty string for direct links with #<token> or /-/sign/d so a dead link is never printed', () => {
    const secretToken = 'SECRET_TOKEN_43_CHARS_DO_NOT_LEAK_123456789';
    expect(formatStandeeFallbackLink(`https://app.ludy.vn/-/sign/d?utm_source=counter#${secretToken}`)).toBe('');
    expect(formatStandeeFallbackLink('https://app.ludy.vn/-/sign/d')).toBe('');
  });

  it('formats openable public hub URL cleanly without scheme', () => {
    expect(formatStandeeFallbackLink('https://app.ludy.vn/-/sign/p/phong-kham-an-tam')).toBe(
      'app.ludy.vn/-/sign/p/phong-kham-an-tam',
    );
  });

  it('rejects non-http protocols for fallback links', () => {
    expect(formatStandeeFallbackLink('javascript:alert(1)')).toBe('');
  });

  it('returns 3 short instructions in VI and EN without em/en dashes', () => {
    const viSteps = getStandeePosterInstructions('vi');
    const enSteps = getStandeePosterInstructions('en');
    expect(viSteps).toHaveLength(3);
    expect(enSteps).toHaveLength(3);
    for (const step of [...viSteps, ...enSteps]) {
      expect(step.length).toBeLessThanOrEqual(80);
      expect(step).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

describe('buildQrStandeePosterHtml', () => {
  const secretToken = 'TOP_SECRET_FRAGMENT_TOKEN_NEVER_PRINT_12345';
  const signingUrl = `https://app.ludy.vn/-/sign/d#${secretToken}`;
  const hubUrl = 'https://app.ludy.vn/-/sign/p/nha-khoa-an-tam';

  it('generates a clean 1-page A4 print poster using public hub fallback link and never leaking #<token>', () => {
    const qr = safeQrSvgPath(signingUrl, 4);
    expect(qr.ok).toBe(true);
    if (!qr.ok) return;

    const html = buildQrStandeePosterHtml({
      companyName: 'Phòng khám Nha khoa An Tâm',
      documentTitle: 'Phiếu đồng ý điều trị',
      signingUrl,
      fallbackUrl: hubUrl,
      qrSvgPath: qr.d,
      qrViewBoxSize: qr.size,
      paperSize: 'a4',
      locale: 'vi',
      accentColor: '#0f766e',
      deskNote: 'Quầy lễ tân tầng 1',
    });

    expect(html).toContain('@page { size: A4 portrait; margin: 12mm; }');
    expect(html).toContain('data-paper-size="a4"');
    expect(html).toContain('Phòng khám Nha khoa An Tâm');
    expect(html).toContain('Phiếu đồng ý điều trị');
    expect(html).toContain('1. Mở camera điện thoại hoặc Zalo');
    expect(html).toContain('app.ludy.vn/-/sign/p/nha-khoa-an-tam');
    expect(html).toContain('Quầy lễ tân tầng 1');
    expect(html).toContain('shape-rendering="crispEdges"');
    expect(html).toContain('overflow: hidden');
    expect(html).not.toContain(secretToken);
    expect(html).not.toContain('/-/sign/d');
    expect(html).not.toContain('<script');
  });

  it('omits Or open / Hoặc mở nhanh line when only a direct link exists and shows staff help text', () => {
    const qr = safeQrSvgPath(signingUrl, 4);
    expect(qr.ok).toBe(true);
    if (!qr.ok) return;

    const viHtml = buildQrStandeePosterHtml({
      companyName: 'Phòng khám An Tâm',
      documentTitle: 'Phiếu khám',
      signingUrl,
      qrSvgPath: qr.d,
      qrViewBoxSize: qr.size,
      paperSize: 'a5',
      locale: 'vi',
    });

    expect(viHtml).not.toContain('Hoặc mở nhanh:');
    expect(viHtml).not.toContain('/-/sign/d');
    expect(viHtml).not.toContain(secretToken);
    expect(viHtml).toContain('Không quét được mã? Nhờ nhân viên quầy gửi liên kết ký.');

    const enHtml = buildQrStandeePosterHtml({
      companyName: 'An Tam Clinic',
      documentTitle: 'Intake Form',
      signingUrl,
      qrSvgPath: qr.d,
      qrViewBoxSize: qr.size,
      paperSize: 'a5',
      locale: 'en',
    });

    expect(enHtml).not.toContain('Or open:');
    expect(enHtml).not.toContain('/-/sign/d');
    expect(enHtml).toContain('Cannot scan? Ask counter staff to share the signing link.');
  });

  it('generates a clean 1-page A5 print poster in English for a public hub link', () => {
    const spaHubUrl = 'https://app.ludy.vn/-/sign/p/lotus-spa';
    const qr = safeQrSvgPath(spaHubUrl, 4);
    expect(qr.ok).toBe(true);
    if (!qr.ok) return;

    const html = buildQrStandeePosterHtml({
      companyName: 'Lotus Spa Saigon',
      documentTitle: 'Guest Waiver Form',
      signingUrl: spaHubUrl,
      qrSvgPath: qr.d,
      qrViewBoxSize: qr.size,
      paperSize: 'a5',
      locale: 'en',
    });

    expect(html).toContain('@page { size: A5 portrait; margin: 8mm; }');
    expect(html).toContain('data-paper-size="a5"');
    expect(html).toContain('Lotus Spa Saigon');
    expect(html).toContain('Guest Waiver Form');
    expect(html).toContain('1. Open your phone camera');
    expect(html).toContain('app.ludy.vn/-/sign/p/lotus-spa');
    expect(html).not.toContain('<script');
  });

  it('escapes HTML injection payloads in company name, title, desk note, and accent color', () => {
    const qr = safeQrSvgPath('https://app.ludy.vn/-/sign/p/acme', 4);
    expect(qr.ok).toBe(true);
    if (!qr.ok) return;

    const html = buildQrStandeePosterHtml({
      companyName: '<script>alert(1)</script>',
      documentTitle: '"><img src=x onerror=alert(2)>',
      signingUrl: 'https://app.ludy.vn/-/sign/p/acme',
      qrSvgPath: qr.d,
      qrViewBoxSize: qr.size,
      paperSize: 'a5',
      locale: 'vi',
      accentColor: 'red; } body { display: none; }',
      deskNote: '<svg onload=alert(3)>',
    });

    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x onerror=alert(2)>');
    expect(html).not.toContain('<svg onload=alert(3)>');
    expect(html).not.toContain('body { display: none; }');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('QrStandeePosterModal & DirectLinkCard SSR', () => {
  it('renders QrStandeePosterModal in VI with A4/A5 switcher, hub fallback link, paired labels, and min-h-11 targets', () => {
    const secretToken = 'SECRET_MODAL_TOKEN_43_CHARS_NEVER_SHOWN_999';
    const html = renderLocale(
      <QrStandeePosterModal
        open
        onOpenChange={() => undefined}
        documentTitle="Phiếu cam kết dịch vụ spa"
        companyName="An Nhiên Spa"
        publicHubUrl="https://app.ludy.vn/-/sign/p/an-nhien-spa"
        directUrl={`https://app.ludy.vn/-/sign/d#${secretToken}`}
        defaultSize="a4"
      />,
      'vi',
    );

    expect(html).toContain('data-testid="qr-standee-poster-modal"');
    expect(html).toContain('data-testid="qr-standee-size-a5-btn"');
    expect(html).toContain('data-testid="qr-standee-size-a4-btn"');
    expect(html).toContain('data-paper-size="a4"');
    expect(html).toContain('data-testid="qr-standee-preview-svg"');
    expect(html).toContain('An Nhiên Spa');
    expect(html).toContain('Phiếu cam kết dịch vụ spa');
    expect(html).toContain('app.ludy.vn/-/sign/p/an-nhien-spa');
    expect(html).toContain('min-h-11');
    expect(html).not.toContain(secretToken);
    expect(html).not.toContain('/-/sign/d');
    assertPairedLabels(html);
  });

  it('renders staff help fallback instead of dead /-/sign/d link in direct-only modal mode', () => {
    const secretToken = 'DIRECT_ONLY_TOKEN_43_CHARS_NEVER_SHOWN_1234';
    const html = renderLocale(
      <QrStandeePosterModal
        open
        onOpenChange={() => undefined}
        documentTitle="Phiếu đăng ký phòng tập"
        companyName="Saigon Fit"
        directUrl={`https://app.ludy.vn/-/sign/d#${secretToken}`}
        defaultSize="a5"
      />,
      'vi',
    );

    expect(html).toContain('data-testid="qr-standee-preview-staff-help"');
    expect(html).not.toContain('data-testid="qr-standee-preview-fallback-link"');
    expect(html).not.toContain('/-/sign/d');
    expect(html).not.toContain(secretToken);
  });

  it('renders the In standee QR action alongside public signing link controls in DirectLinkCard', () => {
    const detail = makeTemplateDetail();
    const viHtml = renderLocale(
      <DirectLinkCard
        detail={detail}
        freshDirectUrl="https://app.ludy.vn/-/sign/d#TOKEN_SAMPLE_43_CHARS_ABCDEFGHIJKLMNOPQRSTU"
        orgSlug="an-nhien-spa"
        orgName="An Nhiên Spa"
        pending={false}
        onToggleEnabled={() => undefined}
        onToggleOtp={() => undefined}
        onRotate={() => undefined}
        onCopyUrl={() => undefined}
      />,
      'vi',
    );

    expect(viHtml).toContain('data-testid="sign-open-qr-standee-poster-btn"');
    expect(viHtml).toContain('In standee QR');
    expect(viHtml).toContain('data-testid="sign-open-standee-kit-btn"');

    const enHtml = renderLocale(
      <DirectLinkCard
        detail={detail}
        freshDirectUrl="https://app.ludy.vn/-/sign/d#TOKEN_SAMPLE_43_CHARS_ABCDEFGHIJKLMNOPQRSTU"
        orgSlug="an-nhien-spa"
        orgName="An Nhiên Spa"
        pending={false}
        onToggleEnabled={() => undefined}
        onToggleOtp={() => undefined}
        onRotate={() => undefined}
        onCopyUrl={() => undefined}
      />,
      'en',
    );

    expect(enHtml).toContain('data-testid="sign-open-qr-standee-poster-btn"');
    expect(enHtml).toContain('Print QR Standee');
  });
});

describe('QrStandeePosterModal interactive switching & print fallback', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.restoreAllMocks();
  });

  it('switches to A4, EN, and public hub, then passes clean A4 HTML to onPrintHtml', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onPrintHtml = vi.fn();

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <QrStandeePosterModal
            open
            onOpenChange={() => undefined}
            documentTitle="Guest Intake Form"
            companyName="Lotus Clinic"
            publicHubUrl="https://app.ludy.vn/-/sign/p/lotus-clinic"
            directUrl="https://app.ludy.vn/-/sign/d#SECRET_TOKEN_43_CHARS_ABCDEFGHIJKLMNOPQRSTU"
            defaultSize="a5"
            onPrintHtml={onPrintHtml}
          />
        </IntlProvider>,
      );
    });

    await act(async () => {
      byTestId(container, 'qr-standee-size-a4-btn')?.dispatchEvent({ type: 'click', bubbles: true });
      byTestId(container, 'qr-standee-locale-en-btn')?.dispatchEvent({ type: 'click', bubbles: true });
      byTestId(container, 'qr-standee-source-hub-btn')?.dispatchEvent({ type: 'click', bubbles: true });
    });

    await act(async () => {
      byTestId(container, 'qr-standee-print-btn')?.dispatchEvent({ type: 'click', bubbles: true });
    });

    expect(onPrintHtml).toHaveBeenCalledTimes(1);
    const [html, size] = onPrintHtml.mock.calls[0] as [string, string];
    expect(size).toBe('a4');
    expect(html).toContain('@page { size: A4 portrait; margin: 12mm; }');
    expect(html).toContain('1. Open your phone camera');
    expect(html).toContain('app.ludy.vn/-/sign/p/lotus-clinic');
  });

  it('falls back to downloading standalone HTML when window.open is blocked', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const origOpen = (window as unknown as { open?: unknown }).open;
    const openSpy = vi.fn(() => null);
    (window as unknown as { open?: unknown }).open = openSpy;
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:standee-test');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const origCreateElement = document.createElement.bind(document);
    let createdAnchor: (FakeDomNode & { href?: string; download?: string; click?: () => void }) | null = null;
    const clickSpy = vi.fn();
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        href?: string;
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = clickSpy;
        createdAnchor = node;
      }
      return node as unknown as HTMLElement;
    });

    vi.useFakeTimers();
    try {
      await act(async () => {
        root.render(
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <QrStandeePosterModal
              open
              onOpenChange={() => undefined}
              documentTitle="Phiếu lễ tân"
              companyName="Spa An Nhiên"
              publicHubUrl="https://app.ludy.vn/-/sign/p/spa-an-nhien"
              defaultSize="a5"
            />
          </IntlProvider>,
        );
      });

      await act(async () => {
        byTestId(container, 'qr-standee-print-btn')?.dispatchEvent({ type: 'click', bubbles: true });
      });

      const anchor = createdAnchor as { href?: string; download?: string } | null;
      expect(openSpy).toHaveBeenCalledWith('', '_blank');
      expect(createUrlSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(anchor?.href).toBe('blob:standee-test');
      expect(anchor?.download).toBe('ludy-standee-a5-phieu-le-tan.html');
      vi.advanceTimersByTime(1000);
      expect(revokeSpy).toHaveBeenCalledWith('blob:standee-test');
    } finally {
      vi.useRealTimers();
      (window as unknown as { open?: unknown }).open = origOpen;
    }
  });

  it('opens a CSP-safe blob tab linked to same-origin app stylesheets with no inline styles and revokes after 60s', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const origLocation = (window as unknown as { location?: unknown }).location;
    const origOpen = (window as unknown as { open?: unknown }).open;
    const origQuerySelectorAll = (document as unknown as { querySelectorAll?: unknown }).querySelectorAll;

    const replaceSpy = vi.fn();
    const popupStub = { opener: window as unknown, location: { replace: replaceSpy } };
    const openSpy = vi.fn(() => popupStub);
    let capturedBlob: Blob | null = null;
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      capturedBlob = obj as Blob;
      return 'blob:standee-tab';
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    (window as unknown as { location?: unknown }).location = { origin: 'https://app.ludy.vn' };
    (window as unknown as { open?: unknown }).open = openSpy;
    (document as unknown as { querySelectorAll?: unknown }).querySelectorAll = (selector: string) => {
      if (selector === 'link[rel="stylesheet"]') {
        return [
          { href: 'https://app.ludy.vn/assets/app.css', getAttribute: () => 'https://app.ludy.vn/assets/app.css' },
          { href: 'https://evil.example/inject.css', getAttribute: () => 'https://evil.example/inject.css' },
        ];
      }
      return [];
    };

    vi.useFakeTimers();
    try {
      await act(async () => {
        root.render(
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <QrStandeePosterModal
              open
              onOpenChange={() => undefined}
              documentTitle="Phiếu lễ tân"
              companyName="Spa An Nhiên"
              publicHubUrl="https://app.ludy.vn/-/sign/p/spa-an-nhien"
              defaultSize="a5"
            />
          </IntlProvider>,
        );
      });

      await act(async () => {
        byTestId(container, 'qr-standee-print-btn')?.dispatchEvent({ type: 'click', bubbles: true });
      });

      expect(openSpy).toHaveBeenCalledWith('', '_blank');
      expect(createUrlSpy).toHaveBeenCalledTimes(1);
      expect(popupStub.opener).toBeNull();
      expect(replaceSpy).toHaveBeenCalledWith('blob:standee-tab');

      const blob = capturedBlob as Blob | null;
      expect(blob).not.toBeNull();
      const tabHtml = await blob!.text();
      expect(tabHtml).toContain('<link rel="stylesheet" href="https://app.ludy.vn/assets/app.css" />');
      expect(tabHtml).not.toContain('evil.example');
      expect(tabHtml).toContain('sign-standee-poster-a5');
      expect(tabHtml).toContain('sign-standee-print-tip');
      expect(tabHtml).not.toContain('<style>');
      expect(tabHtml).not.toContain('style="');

      vi.advanceTimersByTime(60_000);
      expect(revokeSpy).toHaveBeenCalledWith('blob:standee-tab');
    } finally {
      vi.useRealTimers();
      (window as unknown as { location?: unknown }).location = origLocation;
      (window as unknown as { open?: unknown }).open = origOpen;
      (document as unknown as { querySelectorAll?: unknown }).querySelectorAll = origQuerySelectorAll;
    }
  });
});

describe('standeePoster i18n parity & copy-ratchet', () => {
  it('maintains exact VI/EN key parity, <= 140 chars per value, and zero em/en dashes', () => {
    const viSection = viMessages.sign.standeePoster as Record<string, string>;
    const enSection = en.sign.standeePoster as Record<string, string>;

    expect(viSection).toBeDefined();
    expect(enSection).toBeDefined();
    expect(Object.keys(viSection).sort()).toEqual(Object.keys(enSection).sort());

    for (const [key, value] of Object.entries(viSection)) {
      expect(value.length, `vi.sign.standeePoster.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `vi.sign.standeePoster.${key} has em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
    for (const [key, value] of Object.entries(enSection)) {
      expect(value.length, `en.sign.standeePoster.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `en.sign.standeePoster.${key} has em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
