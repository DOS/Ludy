// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Global Mode email compliance defaults (#11195):
// - localization_pack -> [QC] default (false for global, true for vn)
// - org/deployment URL resolution (ludy.so vs ludy.vn vs custom PUBLIC_URL)
// - English/global USD sample merge fields & starter templates vs Vietnamese VND preservation
// - Marketing footer defaults without hardcoded ludy.vn / Vietnam for global orgs
import { describe, expect, it } from 'vitest';
import {
  EMAIL_STARTER_TEMPLATE_IDS,
  zEmailStarterTemplate,
} from '@ludy/kernel-contract';
import {
  DEFAULT_GLOBAL_PUBLIC_URL,
  DEFAULT_VN_PUBLIC_URL,
  allStarterTemplates,
  defaultLegalAddressForPack,
  defaultMarketingFooterContext,
  defaultQcLabelForPack,
  lintEmailCampaign,
  renderEmailTemplate,
  resolveEmailDefaultPublicUrl,
  sampleMergeFields,
  starterTemplateFor,
} from '../src/domain/index.ts';

describe('Global Mode email compliance defaults (#11195)', () => {
  it('defaults [QC] label off for global orgs and on for Vietnam orgs', () => {
    expect(defaultQcLabelForPack('global')).toBe(false);
    expect(defaultQcLabelForPack('vn')).toBe(true);
    expect(defaultQcLabelForPack(undefined)).toBe(true);
  });

  it('resolves fallback public URLs from explicit URL, custom self-hosted PUBLIC_URL, or localization pack', () => {
    expect(resolveEmailDefaultPublicUrl({ localizationPack: 'global' })).toBe(DEFAULT_GLOBAL_PUBLIC_URL);
    expect(resolveEmailDefaultPublicUrl({ localizationPack: 'vn' })).toBe(DEFAULT_VN_PUBLIC_URL);

    // Explicit custom URL takes precedence; explicit Ludy Cloud brand hosts adapt to org localization pack;
    // explicit localhost yields to configured/pack defaults.
    expect(
      resolveEmailDefaultPublicUrl({
        explicitPublicUrl: 'https://mail.acme.example///',
        configuredPublicUrl: 'https://selfhost.example',
        localizationPack: 'global',
      }),
    ).toBe('https://mail.acme.example');
    expect(
      resolveEmailDefaultPublicUrl({
        explicitPublicUrl: 'https://app.ludy.vn/',
        localizationPack: 'global',
      }),
    ).toBe('https://app.ludy.so');
    expect(
      resolveEmailDefaultPublicUrl({
        explicitPublicUrl: 'https://ludy.vn',
        localizationPack: 'global',
      }),
    ).toBe('https://ludy.so');
    expect(
      resolveEmailDefaultPublicUrl({
        explicitPublicUrl: 'https://app.ludy.vn',
        localizationPack: 'vn',
      }),
    ).toBe('https://app.ludy.vn');
    expect(
      resolveEmailDefaultPublicUrl({
        explicitPublicUrl: 'https://app.ludy.so',
        localizationPack: 'vn',
      }),
    ).toBe('https://app.ludy.vn');
    expect(
      resolveEmailDefaultPublicUrl({
        explicitPublicUrl: 'http://localhost:8080',
        localizationPack: 'global',
      }),
    ).toBe('https://ludy.so');

    // Custom self-hosted PUBLIC_URL takes precedence over default Ludy brand hosts.
    expect(
      resolveEmailDefaultPublicUrl({
        configuredPublicUrl: 'https://erp.acme.example/',
        localizationPack: 'global',
      }),
    ).toBe('https://erp.acme.example');

    // Localhost and Ludy Cloud brand hosts yield to org localization pack.
    expect(
      resolveEmailDefaultPublicUrl({
        configuredPublicUrl: 'http://localhost:8080',
        localizationPack: 'global',
      }),
    ).toBe('https://ludy.so');
    expect(
      resolveEmailDefaultPublicUrl({
        configuredPublicUrl: 'https://app.ludy.vn',
        localizationPack: 'global',
      }),
    ).toBe('https://ludy.so');
    expect(
      resolveEmailDefaultPublicUrl({
        configuredPublicUrl: 'https://app.ludy.so',
        localizationPack: 'vn',
      }),
    ).toBe('https://ludy.vn');
  });

  it('resolves legal address defaults for global countries and Vietnam', () => {
    expect(defaultLegalAddressForPack('vn', 'vi', 'VN')).toBe('Việt Nam');
    expect(defaultLegalAddressForPack('vn', 'en', 'VN')).toBe('Vietnam');
    expect(defaultLegalAddressForPack('global', 'en', 'US')).toBe('United States');
    expect(defaultLegalAddressForPack('global', 'en', 'SG')).toBe('Singapore');
    expect(defaultLegalAddressForPack('global', 'en', null)).toBe('International');
  });

  it('uses USD and ludy.so sample merge fields for global/English previews while keeping VND for Vietnamese', () => {
    const globalEn = sampleMergeFields('Acme Co.', 'Ludy', undefined, {
      locale: 'en',
      localizationPack: 'global',
    });
    expect(globalEn.amount_due).toBe('$1,250');
    expect(globalEn.total_amount).toBe('$4,500');
    expect(globalEn.app_url).toBe('https://ludy.so');
    expect(globalEn.unsubscribe_url).toBe('https://ludy.so/email/unsubscribe?sample=1');
    expect(globalEn.preferences_url).toBe('https://ludy.so/email/preferences?sample=1');
    expect(globalEn.amount_due).not.toContain('VND');
    expect(globalEn.total_amount).not.toContain('VND');

    const vnVi = sampleMergeFields('Công ty Minh Phát', 'Ludy', undefined, {
      locale: 'vi',
      localizationPack: 'vn',
    });
    expect(vnVi.amount_due).toBe('12.500.000 VND');
    expect(vnVi.total_amount).toBe('45.000.000 VND');
    expect(vnVi.app_url).toBe('https://ludy.vn');
    expect(vnVi.unsubscribe_url).toBe('https://ludy.vn/email/unsubscribe?sample=1');
  });

  it('updates English starter templates to USD and ludy.so for global orgs without [QC] while preserving VN starters', () => {
    const globalStarters = allStarterTemplates({ locale: 'en', localizationPack: 'global' });
    expect(globalStarters).toHaveLength(EMAIL_STARTER_TEMPLATE_IDS.length);

    for (const starter of globalStarters) {
      expect(() => zEmailStarterTemplate.parse(starter)).not.toThrow();
      expect(starter.subject.startsWith('[QC]')).toBe(false);
      const serialized = JSON.stringify(starter.blocks);
      expect(serialized).toContain('https://ludy.so');
      expect(serialized).not.toContain('https://ludy.vn');
      expect(serialized).not.toContain('VND');

      const lintIssues = lintEmailCampaign({
        subject: starter.subject,
        preheader: starter.preheader,
        blocks: starter.blocks,
        qcLabelEnabled: false,
      });
      expect(lintIssues, `global:${starter.id}`).toEqual([]);
    }

    const promoEn = starterTemplateFor('seasonal_promo', 'en', { localizationPack: 'global' });
    expect(JSON.stringify(promoEn.blocks)).toContain('[$50]');
    expect(JSON.stringify(promoEn.blocks)).not.toContain('500,000 VND');

    // Vietnamese starter templates keep [QC], ludy.vn, and VND example intact.
    const vnStarters = allStarterTemplates({ locale: 'vi', localizationPack: 'vn' });
    expect(vnStarters).toHaveLength(EMAIL_STARTER_TEMPLATE_IDS.length);
    for (const starter of vnStarters) {
      expect(starter.subject.startsWith('[QC] ')).toBe(true);
      expect(JSON.stringify(starter.blocks)).toContain('https://ludy.vn');
    }
    const promoVi = starterTemplateFor('seasonal_promo', 'vi', { localizationPack: 'vn' });
    expect(JSON.stringify(promoVi.blocks)).toContain('[500.000 VND]');

    // Global org admin explicitly enabling [QC] gets [QC] prefix with global URLs.
    const promoGlobalQc = starterTemplateFor('seasonal_promo', 'en', {
      localizationPack: 'global',
      qcLabelEnabled: true,
    });
    expect(promoGlobalQc.subject.startsWith('[QC] ')).toBe(true);
    expect(JSON.stringify(promoGlobalQc.blocks)).toContain('https://ludy.so');
  });

  it('uses pack-aware footer URLs and legal address in defaultMarketingFooterContext and renderEmailTemplate', () => {
    const footerGlobal = defaultMarketingFooterContext('en', 'Acme Co.', {}, {
      localizationPack: 'global',
      countryCode: 'US',
    });
    expect(footerGlobal.legalAddress).toBe('United States');
    expect(footerGlobal.unsubscribeUrl).toBe('https://ludy.so/email/unsubscribe');
    expect(footerGlobal.preferencesUrl).toBe('https://ludy.so/email/preferences');

    const rendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale: 'en',
        subject: 'Monthly product update',
        preheader: 'What shipped this month',
        blocks: [{ type: 'text', text: 'Hello {{recipient_name}}' }],
      },
      { org_name: 'Acme Co.', recipient_name: 'Alex' },
      undefined,
      { localizationPack: 'global', countryCode: 'SG' },
    );
    expect(rendered.html).toContain('Singapore');
    expect(rendered.html).toContain('https://ludy.so/email/unsubscribe');
    expect(rendered.html).toContain('Hủy đăng ký / Unsubscribe');
    expect(rendered.html).not.toContain('https://ludy.vn');
    expect(rendered.html).not.toContain('Vietnam');
  });
});
