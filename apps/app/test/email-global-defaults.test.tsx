// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for Global Mode email defaults (#11195):
// Verifies ludy.so vs ludy.vn URL resolution, USD English preview values, global footer copy,
// default campaign blocks, and host-aware UTM sample URL previews.
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  DEFAULT_GLOBAL_EMAIL_URL,
  DEFAULT_VN_EMAIL_URL,
  defaultEmailUtmSampleUrl,
  resolveEmailDefaultPack,
  resolveEmailDefaultSiteUrl,
} from '../src/lib/email-defaults.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => String(e),
  fetchEmailPreviewTicket: vi.fn(),
  isTrustedEmailPreviewUrl: () => false,
  orpc: {},
  queryClient: {},
  takeOrgLeftNotice: () => null,
}));

const { EmailSafeBlockPreview, makeDefaultEmailBlock, resolvePreviewCopy } = await import(
  '../src/components/email-block-composer.tsx'
);
const { defaultCampaignBlocks } = await import('../src/components/email-campaigns-panel.tsx');
const { buildSandboxedStepPreviewHtml } = await import('../src/components/email-sequences-panel.tsx');
const { EmailUtmSection } = await import('../src/components/email-utm-section.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
        {node}
      </IntlProvider>
    </I18nProvider>,
  );
}

describe('Email Global Mode UI defaults (#11195)', () => {
  it('resolves ludy.so for global pack or ludy.so host and ludy.vn for Vietnam pack', () => {
    expect(resolveEmailDefaultPack('global', 'app.ludy.vn')).toBe('global');
    expect(resolveEmailDefaultPack('vn', 'app.ludy.so')).toBe('vn');
    expect(resolveEmailDefaultPack(undefined, 'app.ludy.so')).toBe('global');
    expect(resolveEmailDefaultPack(undefined, 'ludy.so')).toBe('global');
    expect(resolveEmailDefaultPack(undefined, 'app.ludy.vn')).toBe('vn');

    expect(resolveEmailDefaultSiteUrl({ localizationPack: 'global' })).toBe(DEFAULT_GLOBAL_EMAIL_URL);
    expect(resolveEmailDefaultSiteUrl({ localizationPack: 'vn' })).toBe(DEFAULT_VN_EMAIL_URL);
    expect(resolveEmailDefaultSiteUrl({ hostname: 'app.ludy.so' })).toBe('https://ludy.so');
    expect(defaultEmailUtmSampleUrl({ localizationPack: 'global' })).toBe('https://ludy.so/promo');
    expect(defaultEmailUtmSampleUrl({ localizationPack: 'vn' })).toBe('https://ludy.vn/promo');
  });

  it('creates pack-aware default blocks and USD English preview values', () => {
    const globalButton = makeDefaultEmailBlock('button', 'en', { localizationPack: 'global' });
    expect(globalButton.type === 'button' ? globalButton.url : '').toBe('https://ludy.so');

    const globalImage = makeDefaultEmailBlock('image', 'en', { localizationPack: 'global' });
    expect(globalImage.type === 'image' ? globalImage.url : '').toBe('https://ludy.so/logo.png');

    const globalPromo = makeDefaultEmailBlock('promo', 'en', { localizationPack: 'global' });
    expect(globalPromo.type === 'promo' ? globalPromo.buttonUrl : '').toBe('https://ludy.so');

    const vnButton = makeDefaultEmailBlock('button', 'vi', { localizationPack: 'vn' });
    expect(vnButton.type === 'button' ? vnButton.url : '').toBe('https://ludy.vn');

    expect(resolvePreviewCopy('Due: {{amount_due}} · {{unsubscribe_url}}', 'en', 'global')).toBe(
      'Due: $1,250 · https://ludy.so/email/unsubscribe',
    );
    expect(resolvePreviewCopy('Cần thanh toán: {{amount_due}} · {{unsubscribe_url}}', 'vi', 'vn')).toBe(
      'Cần thanh toán: 12.500.000 VND · https://ludy.vn/email/unsubscribe',
    );

    const previewGlobal = renderWithIntl(
      'en',
      <EmailSafeBlockPreview
        kind="campaign"
        locale="en"
        localizationPack="global"
        subject="Product launch"
        preheader=""
        blocks={[{ type: 'text', text: 'Amount {{amount_due}}' }]}
        viewport="desktop"
      />,
    );
    expect(previewGlobal).toContain('$1,250');
    expect(previewGlobal).toContain('International');
    expect(previewGlobal).not.toContain('Vietnam');
    expect(previewGlobal).not.toContain('VND');
    expect(previewGlobal).toContain('Hủy đăng ký / Unsubscribe');
  });

  it('builds pack-aware default campaign blocks and UTM sample URLs', () => {
    const globalBlocks = defaultCampaignBlocks('en', 'global');
    const globalBtn = globalBlocks.find((b) => b.type === 'button');
    expect(globalBtn && globalBtn.type === 'button' ? globalBtn.url : '').toBe('https://ludy.so');

    const vnBlocks = defaultCampaignBlocks('vi', 'vn');
    const vnBtn = vnBlocks.find((b) => b.type === 'button');
    expect(vnBtn && vnBtn.type === 'button' ? vnBtn.url : '').toBe('https://ludy.vn');

    const noop = () => {};
    const htmlGlobalUtm = renderWithIntl(
      'en',
      <EmailUtmSection
        testIdPrefix="global-utm"
        utmEnabled
        utmSource=""
        utmMedium=""
        utmCampaign=""
        utmContent=""
        onUtmEnabledChange={noop}
        onUtmSourceChange={noop}
        onUtmMediumChange={noop}
        onUtmCampaignChange={noop}
        onUtmContentChange={noop}
        fallbackName="Spring Launch"
        fallbackCampaignSlug="campaign"
        localizationPack="global"
        defaultOpen
      />,
    );
    expect(htmlGlobalUtm).toContain('https://ludy.so/promo?utm_source=ludy_email');
    expect(htmlGlobalUtm).not.toContain('https://ludy.vn');

    const htmlVnUtm = renderWithIntl(
      'vi',
      <EmailUtmSection
        testIdPrefix="vn-utm"
        utmEnabled
        utmSource=""
        utmMedium=""
        utmCampaign=""
        utmContent=""
        onUtmEnabledChange={noop}
        onUtmSourceChange={noop}
        onUtmMediumChange={noop}
        onUtmCampaignChange={noop}
        onUtmContentChange={noop}
        fallbackName="Khuyến mãi"
        fallbackCampaignSlug="campaign"
        localizationPack="vn"
        defaultOpen
      />,
    );
    expect(htmlVnUtm).toContain('https://ludy.vn/promo?utm_source=ludy_email');
  });

  it('omits [QC] prefix in sequence step preview when qcLabelEnabled is false', () => {
    const step = {
      subject: 'Welcome to Acme',
      preheader: 'Day 0',
      locale: 'en' as const,
      blocks: [{ type: 'text' as const, text: 'Hello {{recipient_name}}' }],
    };
    const globalHtml = buildSandboxedStepPreviewHtml(step, { qcLabelEnabled: false });
    expect(globalHtml).toContain('<strong>Welcome to Acme</strong>');
    expect(globalHtml).not.toContain('[QC]');

    const vnHtml = buildSandboxedStepPreviewHtml(step, { qcLabelEnabled: true });
    expect(vnHtml).toContain('<strong>[QC] Welcome to Acme</strong>');
  });
});
