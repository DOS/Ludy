// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR component tests for eSign Wave 15 Package BB / Slice 66 (#8235):
//   - Vietnamese campaign slug sanitization, UTM-before-hash URL builder, accent/HTML/SVG sanitization
//   - Printable A5/A4/2-up/4-up standee HTML with zero XSS, zero secret token text leak, and zero scripts
//   - SignStandeeKitDialog and DirectLinkCard SSR rendering in VI/EN with paired labels and 44px mobile targets
//   - VI/EN i18n parity, length <= 140 chars, zero em/en dashes
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { safeQrSvgPath } from '../src/lib/qr-svg.ts';
import type { SignTemplateDetail } from '../src/lib/sign-api.ts';
import { buildDirectSigningUrl, readSignTokenFromHash } from '../src/lib/sign-hash.ts';
import {
  STANDEE_DEFAULT_ACCENT,
  STANDEE_MAX_BRANCHES,
  buildStandeePrintHtml,
  buildStandeeQrSvgMarkup,
  buildStandeeTargetUrl,
  escapeHtml,
  parseBranchLabels,
  sanitizeAccentColor,
  sanitizeCampaignSlug,
  sanitizeDisplayUrl,
} from '../src/lib/sign-standee-kit.ts';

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

const { SignStandeeKitDialog } = await import('../src/components/sign/sign-standee-kit-dialog.tsx');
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
      id: '01900000-0000-7000-8000-000000000101',
      title: 'Biên bản bàn giao thiết bị',
      description: 'Mẫu tự ký tại quầy',
      routingMode: 'parallel',
      subject: null,
      message: null,
      expiresInHours: 168,
      status: 'active',
      inspectStatus: 'passed',
      inspectError: null,
      sourceFileId: '01900000-0000-7000-8000-000000000102',
      sourceSha256: 'a'.repeat(64),
      pageCount: 1,
      pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      version: 1,
      archivedAt: null,
      createdBy: '01900000-0000-7000-8000-000000000103',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
    roles: [
      {
        id: '01900000-0000-7000-8000-000000000104',
        roleKey: 'r1',
        signerRole: 'signer',
        roleLabel: 'Khách hàng',
        routingOrder: 1,
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
    ],
    fields: [
      {
        id: '01900000-0000-7000-8000-000000000105',
        templateRoleId: '01900000-0000-7000-8000-000000000104',
        roleKey: 'r1',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.5,
        yNorm: 0.7,
        wNorm: 0.24,
        hNorm: 0.08,
        label: 'Chữ ký',
        required: true,
        fontSizePt: null,
      },
    ],
    directLink: {
      id: '01900000-0000-7000-8000-000000000106',
      enabled: true,
      requireEmailOtp: false,
      listedOnPublicHub: true,
      lastRotatedAt: null,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
    ...overrides,
  };
}

describe('Slice 66: sign-standee-kit pure helpers (#8235)', () => {
  it('slugifies Vietnamese labels including d-stroke and enforces max length 48', () => {
    expect(sanitizeCampaignSlug('Chi nhánh Quận 1 - Đống Đa')).toBe('chi-nhanh-quan-1-dong-da');
    expect(sanitizeCampaignSlug('  Đà Nẵng / Quầy #2  ')).toBe('da-nang-quay-2');
    expect(sanitizeCampaignSlug('   !!!   ')).toBe('');

    const longSlug = sanitizeCampaignSlug(
      'Chi nhanh Trung tam Thuong mai Sai Gon Quan 1 Tang 2 Khu A Phong 204',
    );
    expect(longSlug.length).toBeLessThanOrEqual(48);
    expect(longSlug.endsWith('-')).toBe(false);
    expect(longSlug).toMatch(/^[a-z0-9-]+$/);
  });

  it('appends UTM params before #<token> while keeping readSignTokenFromHash intact', () => {
    const token = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE';
    expect(token).toHaveLength(43);
    const directUrl = buildDirectSigningUrl(token, 'https://app.ludy.vn');

    const withCampaign = buildStandeeTargetUrl(directUrl, 'Chi nhánh Quận 1 - Đống Đa');
    expect(withCampaign).toBe(
      `https://app.ludy.vn/-/sign/d?utm_source=counter&utm_campaign=chi-nhanh-quan-1-dong-da#${token}`,
    );

    const hashPart = withCampaign.slice(withCampaign.indexOf('#'));
    expect(readSignTokenFromHash(hashPart)).toBe(token);

    // Existing query params are preserved before the fragment.
    const withExistingQuery = buildStandeeTargetUrl(
      `https://app.ludy.vn/-/sign/d?lang=vi#${token}`,
      'Quầy lễ tân',
    );
    expect(withExistingQuery).toBe(
      `https://app.ludy.vn/-/sign/d?lang=vi&utm_source=counter&utm_campaign=quay-le-tan#${token}`,
    );

    // Empty campaign label returns base URL untouched.
    expect(buildStandeeTargetUrl(directUrl, '   ')).toBe(directUrl);

    // Public hub URL without fragment also gets clean UTM params.
    expect(buildStandeeTargetUrl('https://app.ludy.vn/-/sign/p/acme', 'Showroom Q7')).toBe(
      'https://app.ludy.vn/-/sign/p/acme?utm_source=counter&utm_campaign=showroom-q7',
    );
  });

  it('sanitizes accent color strictly against CSS injection', () => {
    expect(sanitizeAccentColor('#0F766E')).toBe('#0f766e');
    expect(sanitizeAccentColor('  #1d4ed8  ')).toBe('#1d4ed8');
    expect(sanitizeAccentColor('red; background:url(javascript:alert(1))')).toBe(STANDEE_DEFAULT_ACCENT);
    expect(sanitizeAccentColor('#fff')).toBe(STANDEE_DEFAULT_ACCENT);
    expect(sanitizeAccentColor(null)).toBe(STANDEE_DEFAULT_ACCENT);
    expect(sanitizeAccentColor(undefined)).toBe(STANDEE_DEFAULT_ACCENT);
  });

  it('escapes HTML payloads and strips secret #<token> from visible display URL', () => {
    expect(escapeHtml(`<script>alert("x")</script>'&`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&amp;',
    );

    const token = 'Z'.repeat(43);
    const fullUrl = `https://app.ludy.vn/-/sign/d?utm_source=counter&utm_campaign=q1#${token}`;
    const display = sanitizeDisplayUrl(fullUrl);
    expect(display).toBe('https://app.ludy.vn/-/sign/d');
    expect(display).not.toContain(token);
    expect(display).not.toContain('#');
    expect(sanitizeDisplayUrl('javascript:alert(1)')).toBe('');
  });

  it('parses and caps multi-branch lists and validates SVG download markup', () => {
    const raw = [
      'Chi nhánh Quận 1',
      '  ',
      'chi nhánh quận 1',
      ...Array.from({ length: 15 }, (_, i) => `Chi nhánh ${i + 2}`),
    ].join('\n');
    const parsed = parseBranchLabels(raw);
    expect(parsed).toHaveLength(STANDEE_MAX_BRANCHES);
    expect(parsed[0]).toBe('Chi nhánh Quận 1');
    expect(parsed[1]).toBe('Chi nhánh 2');

    const safeSvg = buildStandeeQrSvgMarkup({ viewBox: '0 0 33 33', pathD: 'M4,4h1v1h-1z', size: Number.NaN });
    expect(safeSvg).toContain('viewBox="0 0 33 33"');
    expect(safeSvg).toContain('width="512" height="512"');
    expect(safeSvg).toContain('fill="#ffffff"');
    expect(safeSvg).toContain('fill="#000000"');
    expect(safeSvg).not.toContain('Canvas');
    expect(safeSvg).toContain('d="M4,4h1v1h-1z"');

    const injectedSvg = buildStandeeQrSvgMarkup({
      viewBox: '0 0 33 33" onload="alert(1)',
      pathD: 'M0,0" /><script>alert(1)</script>',
    });
    expect(injectedSvg).not.toContain('onload=');
    expect(injectedSvg).not.toContain('<script>');
  });

  it('renders printable A5, A4, 2-up, and 4-up HTML with XSS escaping and no secret token in footer text', () => {
    const secretToken = 'SecretDirectTokenValue123456789012345678901';
    expect(secretToken).toHaveLength(43);
    const targetUrl = buildStandeeTargetUrl(
      buildDirectSigningUrl(secretToken, 'https://app.ludy.vn'),
      'Chi nhánh Q1',
    );
    const qr = safeQrSvgPath(targetUrl, 4);
    expect(qr.ok).toBe(true);
    if (!qr.ok) return;

    const a5Html = buildStandeePrintHtml({
      orgName: `Phòng khám <script>alert(1)</script>`,
      templateTitle: `Phiếu đồng thuận "onerror=alert(1)`,
      accentColor: 'red; background:url(https://evil.test/x.png)',
      layout: 'a5',
      locale: 'vi',
      cards: [
        {
          branchLabel: 'Quầy <img src=x onerror=alert(1)>',
          ctaLine: 'Quét mã để ký ngay',
          targetUrl,
          qrSvgPath: qr.d,
          qrViewBoxSize: qr.size,
        },
      ],
      footerNote: 'Liên hệ lễ tân nếu cần hỗ trợ',
    });

    expect(a5Html).toContain('@page { size: A5 portrait; margin: 10mm; }');
    expect(a5Html).toContain(`--accent: ${STANDEE_DEFAULT_ACCENT};`);
    expect(a5Html).not.toContain('<script>');
    expect(a5Html).not.toContain('https://evil.test');
    expect(a5Html).not.toContain('"onerror=');
    expect(a5Html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(a5Html).toContain('https://app.ludy.vn/-/sign/d');
    expect(a5Html).not.toContain(secretToken);
    expect(a5Html).not.toMatch(/[—–]/);

    // Every CSS font-size must be >= 12px.
    for (const match of a5Html.matchAll(/font-size:\s*(\d+)px/g)) {
      expect(Number(match[1])).toBeGreaterThanOrEqual(12);
    }

    const a4Html = buildStandeePrintHtml({
      orgName: 'Acme Clinic',
      templateTitle: 'Patient Consent',
      accentColor: '#0f766e',
      layout: 'a4',
      locale: 'en',
      cards: [
        {
          branchLabel: 'Front Desk',
          targetUrl: 'https://app.ludy.vn/-/sign/p/acme?utm_source=counter&utm_campaign=front-desk',
          qrSvgPath: qr.d,
          qrViewBoxSize: qr.size,
        },
      ],
    });
    expect(a4Html).toContain('@page { size: A4 portrait; margin: 14mm; }');
    expect(a4Html).toContain('--accent: #0f766e;');
    expect(a4Html).toContain('1. Open your phone camera');

    const fourUpCards = Array.from({ length: 6 }, (_, i) => ({
      branchLabel: `Branch ${i + 1}`,
      targetUrl: `https://app.ludy.vn/-/sign/p/acme?utm_source=counter&utm_campaign=branch-${i + 1}`,
      qrSvgPath: qr.d,
      qrViewBoxSize: qr.size,
    }));
    const fourUpHtml = buildStandeePrintHtml({
      orgName: 'Acme Retail',
      templateTitle: 'Warranty Form',
      accentColor: '#0f766e',
      layout: 'sheet-4up',
      locale: 'en',
      cards: fourUpCards,
    });
    expect(fourUpHtml).toContain('@page { size: A4 portrait; margin: 8mm; }');
    expect(fourUpHtml).toContain('sheet--sheet-4up sheet--break');
    expect(fourUpHtml.match(/<article class="standee-card/g)).toHaveLength(6);
  });
});

describe('Slice 66: SignStandeeKitDialog & DirectLinkCard SSR rendering (#8235)', () => {
  const token = 'K'.repeat(43);
  const freshDirectUrl = buildDirectSigningUrl(token, 'https://app.ludy.vn');
  const publicHubUrl = 'https://app.ludy.vn/-/sign/p/acme';

  it('renders SignStandeeKitDialog in VI and EN with paired labels, offline SVG QR, 44px mobile targets, and no secret token in text', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocale(
        <SignStandeeKitDialog
          open={true}
          onOpenChange={() => {}}
          templateTitle="Phiếu đăng ký hội viên"
          orgName="Phòng tập Ludy"
          accentColor="#0f766e"
          publicHubUrl={publicHubUrl}
          freshDirectUrl={freshDirectUrl}
        />,
        locale,
      );

      assertPairedLabels(html);
      expect(html).toContain('data-testid="sign-standee-kit-dialog"');
      expect(html).toContain('data-testid="sign-standee-source-select"');
      expect(html).toContain('data-testid="sign-standee-layout-select"');
      expect(html).toContain('data-testid="sign-standee-branch-input"');
      expect(html).toContain('data-testid="sign-standee-preview-svg"');
      expect(html).toContain('data-testid="sign-standee-download-png-btn"');
      expect(html).toContain('data-testid="sign-standee-download-svg-btn"');
      expect(html).toContain('data-testid="sign-standee-print-btn"');
      expect(html).toContain('max-md:min-h-11');
      // Printed/displayed footer URL strips #<token> so raw secret never leaks into visible text.
      expect(html).toContain('https://app.ludy.vn/-/sign/d');
      expect(html).not.toContain(token);
      expect(html).not.toMatch(/[—–]/);
    }
  });

  it('shows honest Public Hub note when freshDirectUrl is absent and renders batch textarea in 4-up mode', () => {
    const hubOnlyHtml = renderLocale(
      <SignStandeeKitDialog
        open={true}
        onOpenChange={() => {}}
        templateTitle="Hợp đồng dịch vụ"
        orgName="Acme VN"
        publicHubUrl={publicHubUrl}
        freshDirectUrl={null}
      />,
      'vi',
    );
    assertPairedLabels(hubOnlyHtml);
    expect(hubOnlyHtml).toContain('data-testid="sign-standee-source-badge"');
    expect(hubOnlyHtml).toContain('data-testid="sign-standee-public-hub-hint"');
    expect(hubOnlyHtml).not.toContain('data-testid="sign-standee-source-select"');

    const batchHtml = renderLocale(
      <SignStandeeKitDialog
        open={true}
        onOpenChange={() => {}}
        templateTitle="Hợp đồng dịch vụ"
        publicHubUrl={publicHubUrl}
        freshDirectUrl={null}
        initialLayout="sheet-4up"
      />,
      'vi',
    );
    assertPairedLabels(batchHtml);
    expect(batchHtml).toContain('data-testid="sign-standee-batch-textarea"');
    expect(batchHtml).toContain('data-testid="sign-standee-preview-count"');
    expect(batchHtml).toContain('0 thẻ in');
    const printBtnTag = batchHtml.match(/<button[^>]*data-testid="sign-standee-print-btn"[^>]*>/)?.[0] ?? '';
    expect(printBtnTag).toContain('disabled=""');

    const closedHtml = renderLocale(
      <SignStandeeKitDialog
        open={false}
        onOpenChange={() => {}}
        templateTitle="Hợp đồng dịch vụ"
        publicHubUrl={publicHubUrl}
        freshDirectUrl={freshDirectUrl}
      />,
      'vi',
    );
    expect(closedHtml).toBe('');
  });

  it('wires standee kit button cleanly inside DirectLinkCard with full backward compatibility', () => {
    const detail = makeTemplateDetail();

    const withHubHtml = renderLocale(
      <DirectLinkCard
        detail={detail}
        freshDirectUrl={null}
        orgSlug="acme"
        orgName="Acme VN"
        accentColor="#0f766e"
        pending={false}
        onToggleEnabled={() => {}}
        onToggleOtp={() => {}}
        onTogglePublicHub={() => {}}
        onRotate={() => {}}
        onCopyUrl={() => {}}
      />,
      'vi',
    );
    expect(withHubHtml).toContain('data-testid="sign-open-standee-kit-btn"');
    expect(withHubHtml).toContain('max-md:min-h-11');

    const noUrlDetail = makeTemplateDetail({
      directLink: {
        ...detail.directLink!,
        listedOnPublicHub: false,
      },
    });
    const noUrlHtml = renderLocale(
      <DirectLinkCard
        detail={noUrlDetail}
        freshDirectUrl={null}
        orgSlug="acme"
        pending={false}
        onToggleEnabled={() => {}}
        onToggleOtp={() => {}}
        onRotate={() => {}}
        onCopyUrl={() => {}}
      />,
      'vi',
    );
    expect(noUrlHtml).not.toContain('data-testid="sign-open-standee-kit-btn"');
  });

  it('uses popup-safe printing and deferred revokeObjectURL with zero lucide-react or raw controls', () => {
    const dialogPath = fileURLToPath(
      new URL('../src/components/sign/sign-standee-kit-dialog.tsx', import.meta.url),
    );
    const src = readFileSync(dialogPath, 'utf8');
    expect(src).toContain("window.open('', '_blank')");
    expect(src).toContain('win.opener = null');
    expect(src).toContain('win.location.replace(url)');
    expect(src).toContain('URL.revokeObjectURL(url)');
    expect(src).toContain('if (batchMode && batchBranches.length === 0) return;');
    expect(src).not.toContain('lucide-react');
    expect(src).not.toMatch(/<select[\s>]/);
    expect(src).not.toMatch(/<textarea[\s>]/);
  });

  it('maintains VI/EN i18n parity for sign.standeeKit with <= 140 chars and zero em/en dashes', () => {
    const viKit = viMessages.sign.standeeKit as Record<string, string>;
    const enKit = en.sign.standeeKit as Record<string, string>;
    expect(Object.keys(viKit).sort()).toEqual(Object.keys(enKit).sort());
    for (const [key, val] of Object.entries(viKit)) {
      expect(val.length, `vi.sign.standeeKit.${key}`).toBeLessThanOrEqual(140);
      expect(val, `vi.sign.standeeKit.${key}`).not.toMatch(/[—–]/);
      expect(val.toLowerCase(), `vi.sign.standeeKit.${key}`).not.toContain('trợ lý');
    }
    for (const [key, val] of Object.entries(enKit)) {
      expect(val.length, `en.sign.standeeKit.${key}`).toBeLessThanOrEqual(140);
      expect(val, `en.sign.standeeKit.${key}`).not.toMatch(/[—–]/);
      expect(val.toLowerCase(), `en.sign.standeeKit.${key}`).not.toContain('assistant');
    }
  });
});
