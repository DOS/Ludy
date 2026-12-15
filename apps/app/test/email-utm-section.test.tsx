// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for EmailUtmSection and EmailUtmDetailBadge (#8945):
// Verifies collapsible DisclosureCard, Switch toggle, 4 custom inputs, live tagged sample URL preview,
// inline validation error, 44px mobile touch targets, and VI/EN copy parity with zero literal coworker names.
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => String(e),
}));

const { EmailUtmDetailBadge, EmailUtmSection, buildUtmSavePayload, hasInvalidUtmInputs } = await import(
  '../src/components/email-utm-section.tsx'
);

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </I18nProvider>,
  );
}

describe('EmailUtmSection & EmailUtmDetailBadge UI (#8945)', () => {
  const noop = () => {};

  it('renders toggle, 4 inputs, live tagged sample URL preview, and 44px targets when open and enabled', () => {
    const htmlVi = renderWithIntl(
      'vi',
      <EmailUtmSection
        testIdPrefix="email-campaign-utm"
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
        fallbackName="Khuyến mãi Tết Đinh Mùi"
        fallbackCampaignSlug="campaign"
        defaultContentValue="variant-a"
        sampleUrl="https://shop.vn/tet?plan=sme#buy"
        defaultOpen
      />,
    );

    expect(htmlVi).toContain('data-testid="email-campaign-utm-section"');
    expect(htmlVi).toContain('data-testid="email-campaign-utm-toggle"');
    expect(htmlVi).toContain('data-testid="email-campaign-utm-source"');
    expect(htmlVi).toContain('data-testid="email-campaign-utm-medium"');
    expect(htmlVi).toContain('data-testid="email-campaign-utm-campaign"');
    expect(htmlVi).toContain('data-testid="email-campaign-utm-content"');
    expect(htmlVi).toContain('data-testid="email-campaign-utm-preview"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('UTM: Bật');
    expect(htmlVi).toContain(
      'https://shop.vn/tet?plan=sme&amp;utm_source=ludy_email&amp;utm_medium=email&amp;utm_campaign=khuyen-mai-tet-dinh-mui&amp;utm_content=variant-a#buy',
    );
  });

  it('applies custom UTM inputs in live preview and shows inline error on invalid characters', () => {
    const htmlCustom = renderWithIntl(
      'en',
      <EmailUtmSection
        testIdPrefix="email-sequence-utm"
        utmEnabled
        utmSource="newsletter_vn"
        utmMedium="drip"
        utmCampaign="welcome_2027"
        utmContent="step-2"
        onUtmEnabledChange={noop}
        onUtmSourceChange={noop}
        onUtmMediumChange={noop}
        onUtmCampaignChange={noop}
        onUtmContentChange={noop}
        fallbackName="Welcome Sequence"
        fallbackCampaignSlug="sequence"
        defaultContentValue="step-1"
        sampleUrl="https://ludy.vn/docs"
        defaultOpen
      />,
    );
    expect(htmlCustom).toContain('UTM: On');
    expect(htmlCustom).toContain(
      'https://ludy.vn/docs?utm_source=newsletter_vn&amp;utm_medium=drip&amp;utm_campaign=welcome_2027&amp;utm_content=step-2',
    );

    const htmlInvalid = renderWithIntl(
      'vi',
      <EmailUtmSection
        testIdPrefix="email-sequence-utm"
        utmEnabled
        utmSource="bad value!"
        utmMedium=""
        utmCampaign=""
        utmContent=""
        onUtmEnabledChange={noop}
        onUtmSourceChange={noop}
        onUtmMediumChange={noop}
        onUtmCampaignChange={noop}
        onUtmContentChange={noop}
        fallbackName="Welcome"
        fallbackCampaignSlug="sequence"
        defaultOpen
      />,
    );
    expect(htmlInvalid).toContain('data-testid="email-sequence-utm-error"');
    expect(
      hasInvalidUtmInputs({
        utmEnabled: true,
        utmSource: 'bad value!',
        utmMedium: '',
        utmCampaign: '',
        utmContent: '',
      }),
    ).toBe(true);
    expect(
      buildUtmSavePayload({
        utmEnabled: false,
        utmSource: 'bad value!',
        utmMedium: 'email',
        utmCampaign: '',
        utmContent: 'hero_cta',
      }),
    ).toEqual({
      utmEnabled: false,
      utmSource: null,
      utmMedium: 'email',
      utmCampaign: null,
      utmContent: 'hero_cta',
    });
  });

  it('hides inputs when utmEnabled is false and renders detail badges in VI and EN', () => {
    const htmlOff = renderWithIntl(
      'en',
      <EmailUtmSection
        testIdPrefix="email-campaign-utm"
        utmEnabled={false}
        utmSource=""
        utmMedium=""
        utmCampaign=""
        utmContent=""
        onUtmEnabledChange={noop}
        onUtmSourceChange={noop}
        onUtmMediumChange={noop}
        onUtmCampaignChange={noop}
        onUtmContentChange={noop}
        fallbackName="Sale"
        fallbackCampaignSlug="campaign"
        defaultOpen
      />,
    );
    expect(htmlOff).toContain('UTM: Off');
    expect(htmlOff).not.toContain('data-testid="email-campaign-utm-source"');

    const badgeOn = renderWithIntl(
      'vi',
      <EmailUtmDetailBadge
        utmEnabled
        utmSource={null}
        utmMedium={null}
        utmCampaign="tet-2027"
        fallbackName="Tết"
        fallbackCampaignSlug="campaign"
        testId="utm-badge"
      />,
    );
    expect(badgeOn).toContain('UTM: ludy_email / tet-2027');

    const badgeOff = renderWithIntl(
      'en',
      <EmailUtmDetailBadge
        utmEnabled={false}
        utmSource={null}
        utmMedium={null}
        utmCampaign={null}
        fallbackName="Tết"
        fallbackCampaignSlug="campaign"
        testId="utm-badge"
      />,
    );
    expect(badgeOff).toContain('UTM: Off');
  });

  it('maintains exact VI/EN key parity for email.utm with zero em dashes and zero literal coworker names', () => {
    const viKeys = Object.keys(viMessages.email.utm).sort();
    const enKeys = Object.keys(en.email.utm).sort();
    expect(viKeys).toEqual(enKeys);
    for (const val of [...Object.values(viMessages.email.utm), ...Object.values(en.email.utm)]) {
      expect(val).not.toContain('\u2014');
      expect(val).not.toMatch(/\b(Uy|Vy|Ly|Ky|Dy|My)\b/);
    }
  });
});
