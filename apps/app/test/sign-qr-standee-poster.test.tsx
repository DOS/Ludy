// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR component tests for eSign Wave 46A (Slice 149 / #12697):
//   - Printable A4/A5 desk standee QR poster HTML builder (1-page print CSS, zero overflow, zero script, XSS safe)
//   - Token-free fallback short link formatting (never leaks #<token> or query secrets)
//   - QrStandeePosterModal and DirectLinkCard SSR rendering in VI/EN with paired labels and 44px (min-h-11) targets
//   - VI/EN i18n parity, copy length <= 140 chars, zero em/en dashes
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { safeQrSvgPath } from '../src/lib/qr-svg.ts';
import type { SignTemplateDetail } from '../src/lib/sign-api.ts';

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
  it('strips protocol, query string, and secret #<token> fragment from fallback link', () => {
    const secretToken = 'SECRET_TOKEN_43_CHARS_DO_NOT_LEAK_123456789';
    const directUrl = `https://app.ludy.vn/-/sign/d?utm_source=counter#${secretToken}`;
    const formatted = formatStandeeFallbackLink(directUrl);

    expect(formatted).toBe('app.ludy.vn/-/sign/d');
    expect(formatted).not.toContain(secretToken);
    expect(formatted).not.toContain('#');
    expect(formatted).not.toContain('?');
  });

  it('formats public hub URL cleanly without scheme', () => {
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

  it('generates a clean 1-page A4 print poster with company name, title, QR, instructions, and token-free fallback link', () => {
    const qr = safeQrSvgPath(signingUrl, 4);
    expect(qr.ok).toBe(true);
    if (!qr.ok) return;

    const html = buildQrStandeePosterHtml({
      companyName: 'Phòng khám Nha khoa An Tâm',
      documentTitle: 'Phiếu đồng ý điều trị',
      signingUrl,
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
    expect(html).toContain('app.ludy.vn/-/sign/d');
    expect(html).toContain('Quầy lễ tân tầng 1');
    expect(html).toContain('shape-rendering="crispEdges"');
    expect(html).toContain('overflow: hidden');
    expect(html).not.toContain(secretToken);
    expect(html).not.toContain('<script');
  });

  it('generates a clean 1-page A5 print poster in English', () => {
    const hubUrl = 'https://app.ludy.vn/-/sign/p/lotus-spa';
    const qr = safeQrSvgPath(hubUrl, 4);
    expect(qr.ok).toBe(true);
    if (!qr.ok) return;

    const html = buildQrStandeePosterHtml({
      companyName: 'Lotus Spa Saigon',
      documentTitle: 'Guest Waiver Form',
      signingUrl: hubUrl,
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
  it('renders QrStandeePosterModal in VI with A4/A5 switcher, QR SVG, paired labels, and min-h-11 targets', () => {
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
    expect(html).toContain('app.ludy.vn/-/sign/d');
    expect(html).toContain('min-h-11');
    expect(html).not.toContain(secretToken);
    assertPairedLabels(html);
  });

  it('renders QrStandeePosterModal in EN with A5 default layout', () => {
    const html = renderLocale(
      <QrStandeePosterModal
        open
        onOpenChange={() => undefined}
        documentTitle="Gym Membership Waiver"
        companyName="Saigon Fit Club"
        publicHubUrl="https://app.ludy.vn/-/sign/p/saigon-fit"
        defaultSize="a5"
      />,
      'en',
    );

    expect(html).toContain('Print desk QR standee (A4 / A5)');
    expect(html).toContain('data-paper-size="a5"');
    expect(html).toContain('Saigon Fit Club');
    expect(html).toContain('Gym Membership Waiver');
    expect(html).toContain('app.ludy.vn/-/sign/p/saigon-fit');
    assertPairedLabels(html);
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

describe('standeePoster i18n parity & copy-ratchet', () => {
  it('maintains exact VI/EN key parity, <= 140 chars per value, and zero em/en dashes', () => {
    const viSection = (viMessages.sign as Record<string, Record<string, string>>).standeePoster;
    const enSection = (en.sign as Record<string, Record<string, string>>).standeePoster;

    expect(viSection).toBeDefined();
    expect(enSection).toBeDefined();
    expect(Object.keys(viSection!).sort()).toEqual(Object.keys(enSection!).sort());

    for (const [key, value] of Object.entries(viSection!)) {
      expect(value.length, `vi.sign.standeePoster.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `vi.sign.standeePoster.${key} has em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
    for (const [key, value] of Object.entries(enSection!)) {
      expect(value.length, `en.sign.standeePoster.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(value, `en.sign.standeePoster.${key} has em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
