// SPDX-License-Identifier: AGPL-3.0-only
// Option A Ludy Cloud pricing and AI coworker add-on tests (#12737):
// verifies 4 per-org flat tiers in VND and USD, monthly/annual (-20%) toggle semantics,
// operational AI coworker add-ons, top-ups, Founding SME Offer, #tu-host AGPL-3.0 card, and VI/EN parity.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Pricing } from '../src/components/landing/pricing';
import { PricingTiers, tierPriceForCycle } from '../src/components/landing/pricing-tiers';
import { en } from '../src/content/en';
import { globalEn } from '../src/content/global-en';
import { marketingEn } from '../src/content/marketing-en';
import { marketingVi } from '../src/content/marketing-vi';
import { N } from '../src/content/roster';
import { PRIVACY_CONTACT_EMAIL } from '../src/content/site';
import { vi } from '../src/content/vi';

const SRC = join(import.meta.dirname, '..', 'src');

describe('Option A Ludy Cloud pricing (#12737)', () => {
  it('publishes all 4 per-org flat tiers with exact VND and USD monthly/annual (-20%) prices', () => {
    expect(vi.pricing.tiers.map((t) => [t.name, t.monthlyPrice, t.annualPrice, t.popular])).toEqual([
      ['Free OPC', '0 VNĐ', '0 VNĐ', false],
      ['Starter SME', '490.000 VNĐ', '390.000 VNĐ', false],
      ['Growth SME', '1.490.000 VNĐ', '1.190.000 VNĐ', true],
      ['Scale SME', '2.990.000 VNĐ', '2.390.000 VNĐ', false],
    ]);

    expect(en.pricing.tiers.map((t) => [t.name, t.monthlyPrice, t.annualPrice, t.popular])).toEqual([
      ['Free OPC', '0 USD', '0 USD', false],
      ['Starter SME', '39 USD', '29 USD', false],
      ['Growth SME', '99 USD', '79 USD', true],
      ['Scale SME', '199 USD', '159 USD', false],
    ]);

    for (const tier of vi.pricing.tiers) {
      expect(tierPriceForCycle(tier, 'monthly')).toBe(tier.monthlyPrice);
      expect(tierPriceForCycle(tier, 'annual')).toBe(tier.annualPrice);
    }
    for (const tier of en.pricing.tiers) {
      expect(tierPriceForCycle(tier, 'monthly')).toBe(tier.monthlyPrice);
      expect(tierPriceForCycle(tier, 'annual')).toBe(tier.annualPrice);
    }
  });

  it('switches rendered prices and aria-pressed state between monthly and annual (-20%) cycles', () => {
    for (const [label, dict, monthlyExpected, annualExpected] of [
      ['vi', vi, ['490.000 VNĐ', '1.490.000 VNĐ', '2.990.000 VNĐ'], ['390.000 VNĐ', '1.190.000 VNĐ', '2.390.000 VNĐ']],
      ['en', en, ['39 USD', '99 USD', '199 USD'], ['29 USD', '79 USD', '159 USD']],
    ] as const) {
      const monthlyHtml = renderToStaticMarkup(
        createElement(PricingTiers, {
          billing: dict.pricing.billing,
          tiers: dict.pricing.tiers,
          signUpUrl: 'https://app.ludy.vn/signup',
          initialCycle: 'monthly',
        }),
      );
      expect(monthlyHtml, `${label} monthly toggle aria-pressed`).toContain('aria-pressed="true"');
      expect(monthlyHtml, `${label} monthly toggle inactive button`).toContain('aria-pressed="false"');
      expect(monthlyHtml, `${label} monthly save badge`).toContain('-20%');
      expect(monthlyHtml, `${label} >= 44px touch target`).toContain('min-h-11');
      for (const price of monthlyExpected) {
        expect(monthlyHtml, `${label} monthly price ${price}`).toContain(price);
      }
      for (const price of annualExpected) {
        expect(monthlyHtml, `${label} hides annual price ${price}`).not.toContain(price);
      }

      const annualHtml = renderToStaticMarkup(
        createElement(PricingTiers, {
          billing: dict.pricing.billing,
          tiers: dict.pricing.tiers,
          signUpUrl: 'https://app.ludy.vn/signup',
          initialCycle: 'annual',
        }),
      );
      expect(annualHtml, `${label} annual toggle aria-pressed`).toContain('aria-pressed="true"');
      for (const price of annualExpected) {
        expect(annualHtml, `${label} annual price ${price}`).toContain(price);
      }
      for (const price of monthlyExpected) {
        expect(annualHtml, `${label} hides monthly price ${price}`).not.toContain(price);
      }
    }
  });

  it('binds currency to edition across all four (lang, edition) combinations and renders Founding SME + #tu-host', () => {
    const viVnHtml = renderToStaticMarkup(createElement(Pricing, { dict: vi, edition: 'vn' }));
    const enVnHtml = renderToStaticMarkup(createElement(Pricing, { dict: en, edition: 'vn' }));
    const enGlobalHtml = renderToStaticMarkup(createElement(Pricing, { dict: globalEn, edition: 'global' }));
    const viGlobalHtml = renderToStaticMarkup(createElement(Pricing, { dict: vi, edition: 'global' }));

    for (const [label, html, prices] of [
      ['vi/vn', viVnHtml, ['0 VNĐ', '490.000 VNĐ', '1.490.000 VNĐ', '2.990.000 VNĐ', '290.000 VNĐ', '690.000 VNĐ', '100.000 / 500.000 VNĐ', '2.000 VNĐ/HĐ', '0 VNĐ mãi mãi']],
      ['en/vn', enVnHtml, ['0 VND', '490,000 VND', '1,490,000 VND', '2,990,000 VND', '290,000 VND', '690,000 VND', '100,000 / 500,000 VND', '2,000 VND/contract', '0 VND forever']],
      ['en/global', enGlobalHtml, ['0 USD', '39 USD', '99 USD', '199 USD', '25 USD', '59 USD', '10 / 50 USD', '0.20 USD/contract', '0 USD forever']],
      ['vi/global', viGlobalHtml, ['0 USD', '39 USD', '99 USD', '199 USD', '25 USD', '59 USD', '10 / 50 USD', '0,20 USD/HĐ', '0 USD mãi mãi']],
    ] as const) {
      expect(html, `${label} #bang-gia`).toContain('id="bang-gia"');
      expect(html, `${label} #tu-host`).toContain('id="tu-host"');
      expect(html, `${label} AGPL-3.0`).toContain('AGPL-3.0');
      expect(html, `${label} docker compose up`).toContain('docker compose up');
      expect(html, `${label} Founding SME`).toContain('Founding SME');
      expect(html, `${label} Founding contact link`).toContain(
        `mailto:${PRIVACY_CONTACT_EMAIL}?subject=Founding%20SME%20Offer`,
      );
      expect(html, `${label} Zalo ZNS`).toContain('Zalo ZNS');
      for (const name of [N.gm, N.finance, N.sales, N.marketing]) {
        expect(html, `${label} roster ${name}`).toContain(name);
      }
      for (const price of prices) {
        expect(html, `${label} price ${price}`).toContain(price);
      }
    }

    expect(enGlobalHtml).toContain('non-VND book-currency Ludy Finance is rolling out next');
  });

  it('maintains VI/EN parity, 9 core apps + Ludy AI copy, unified module names, and zero em dashes', () => {
    expect(vi.pricing.tiers).toHaveLength(en.pricing.tiers.length);
    expect(vi.pricing.platformStrip.apps).toHaveLength(9);
    expect(vi.pricing.platformStrip.apps).toEqual(en.pricing.platformStrip.apps);
    expect(vi.pricing.coworkers.items).toHaveLength(en.pricing.coworkers.items.length);
    expect(vi.pricing.topUps.items).toHaveLength(en.pricing.topUps.items.length);
    expect(vi.pricing.founding.perks).toHaveLength(en.pricing.founding.perks.length);
    expect(vi.pricing.selfHost.items).toHaveLength(en.pricing.selfHost.items.length);

    for (const [i, viTier] of vi.pricing.tiers.entries()) {
      expect(viTier.items.length, `tier ${viTier.key} item parity`).toBe(en.pricing.tiers[i]?.items.length);
    }

    const requiredModules = ['Ludy Finance', 'Ludy CRM', 'Ludy Marketing', 'Ludy HRM', 'Ludy eSign', 'Ludy Teamwork'];
    for (const [label, pricing] of [
      ['vi', vi.pricing],
      ['en', en.pricing],
    ] as const) {
      const text = JSON.stringify(pricing);
      for (const mod of requiredModules) {
        expect(text, `${label} contains ${mod}`).toContain(mod);
      }
      expect(text, `${label} reflects 9 core apps`).toMatch(/9 (?:ứng dụng cốt lõi|core apps)/);
      expect(text, `${label} no stale 6 apps`).not.toMatch(/6 (?:ứng dụng|apps)/i);
      expect(text, `${label} no em/en dashes`).not.toMatch(/[\u2013\u2014]/);
      expect(text, `${label} no chatbot label`).not.toMatch(/chatbot/i);
    }

    for (const rel of ['content/pricing.ts', 'components/landing/pricing.tsx', 'components/landing/pricing-tiers.tsx']) {
      const src = readFileSync(join(SRC, rel), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(src, `${rel} no em/en dashes`).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('shows an honest pilot notice, routes combo to contact, and aligns Uy and app count wording (#13151)', () => {
    const viVnHtml = renderToStaticMarkup(createElement(Pricing, { dict: vi, edition: 'vn' }));
    const enVnHtml = renderToStaticMarkup(createElement(Pricing, { dict: en, edition: 'vn' }));
    const enGlobalHtml = renderToStaticMarkup(createElement(Pricing, { dict: globalEn, edition: 'global' }));
    const viGlobalHtml = renderToStaticMarkup(createElement(Pricing, { dict: vi, edition: 'global' }));

    for (const [label, html, expectedNotice] of [
      ['vi/vn', viVnHtml, 'Giai đoạn thử nghiệm chưa bật thu phí tự động'],
      ['en/vn', enVnHtml, 'Pilot notice: automatic billing is not live yet'],
      ['en/global', enGlobalHtml, 'Pilot notice: automatic billing is not live yet'],
      ['vi/global', viGlobalHtml, 'Giai đoạn thử nghiệm chưa bật thu phí tự động'],
    ] as const) {
      expect(html, `${label} pilot notice`).toContain(expectedNotice);
      expect(html, `${label} combo contact link`).toContain(
        `mailto:${PRIVACY_CONTACT_EMAIL}?subject=Full%20AI%20Team%20Combo`,
      );
      expect(html, `${label} no buy-now combo wording`).not.toContain('Thuê Combo Full AI Team');
      expect(html, `${label} no buy-now EN combo wording`).not.toContain('Add Full AI Team Combo');
    }

    // Global pilot notices mention the non-VND Finance rollout caveat in both EN and VI.
    expect(enGlobalHtml).toContain('non-VND book-currency Ludy Finance is rolling out next');
    expect(viGlobalHtml).toContain('Ludy Finance đa tiền tệ ngoài VND đang mở rộng tiếp theo');

    // Pilot notice tone aligns with /marketing in both languages.
    expect(marketingVi.pricing.pilotNote).toContain('Giai đoạn thử nghiệm chưa bật thu phí tự động');
    expect(marketingEn.pricing.pilotNote).toContain('automatic billing is not live yet');

    // Top-up validity states online checkout is not open yet while keeping 12-month validity.
    expect(vi.pricing.topUps.validity).toMatch(/khi bật thanh toán.*12 tháng/i);
    expect(en.pricing.topUps.validity).toMatch(/once online checkout launches.*12 months/i);

    // Uy pricing/description agrees between homepage and /marketing in VI and EN.
    const viUy = vi.pricing.coworkers.items.find((w) => w.key === 'marketing');
    const enUy = en.pricing.coworkers.items.find((w) => w.key === 'marketing');
    expect(viUy?.summary).toContain('xem trước AI quảng cáo thử nghiệm');
    expect(enUy?.summary).toContain('basic pilot Ads AI preview');
    expect(marketingVi.pricing.cloud.items.join(' ')).toContain('290.000 VNĐ/tháng');
    expect(marketingVi.pricing.cloud.items.join(' ')).toContain('25 USD/tháng');
    expect(marketingVi.pricing.cloud.items.join(' ')).toContain(N.marketing);
    expect(marketingEn.pricing.cloud.items.join(' ')).toContain('290,000 VND/month');
    expect(marketingEn.pricing.cloud.items.join(' ')).toContain('25 USD/month');
    expect(marketingEn.pricing.cloud.items.join(' ')).toContain(N.marketing);

    // App count wording agrees across hero, app cards, trust metrics, and pricing (6 domain apps + 3 = 9 core apps).
    expect(vi.appCards.title).not.toContain('Sáu ứng dụng cốt lõi');
    expect(en.appCards.title).not.toContain('Six core apps');
    expect(vi.appCards.desc).toContain('9 ứng dụng cốt lõi');
    expect(en.appCards.desc).toContain('9 core apps');
    expect(vi.trust.metrics[0]?.hint).toContain('9 ứng dụng cốt lõi');
    expect(en.trust.metrics[0]?.hint).toContain('9 core apps');
    expect(vi.hero.secondary).not.toContain('6 ứng dụng');
    expect(en.hero.secondary).not.toContain('6 apps');
  });
});
