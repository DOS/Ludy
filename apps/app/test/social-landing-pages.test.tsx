// SPDX-License-Identifier: AGPL-3.0-only
// UI helpers, i18n parity, coworker guardrails, and AI_FEATURE_NAMES wiring tests for campaign landing pages (#12123).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { buildUtmUrl, landingPageUrl, slugFromTitle } from '../src/lib/social-landing-pages.ts';

const AGENTS_SRC = readFileSync(
  fileURLToPath(new URL('../src/routes/agents.tsx', import.meta.url)),
  'utf8',
);
const PAGE_SRC = readFileSync(
  fileURLToPath(new URL('../src/routes/social-landing-pages.tsx', import.meta.url)),
  'utf8',
);

function flattenStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof obj === 'string') {
    out[prefix] = obj;
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      Object.assign(out, flattenStrings(v, prefix ? `${prefix}.${k}` : k));
    }
  }
  return out;
}

describe('campaign landing page helpers & UI invariants (#12123)', () => {
  it('slugifies Vietnamese titles into valid LANDING_PAGE_SLUG values', () => {
    expect(slugFromTitle('Ưu đãi Tết Đinh Mùi 2027')).toBe('uu-dai-tet-dinh-mui-2027');
    expect(slugFromTitle('  Khai trương & Quà tặng  ')).toBe('khai-truong-qua-tang');
    expect(slugFromTitle('A')).toBe('a-page');
    expect(slugFromTitle('')).toBe('chien-dich-page');
    expect(slugFromTitle('x'.repeat(80))).toHaveLength(60);
  });

  it('builds public URLs and UTM-tagged share URLs cleanly', () => {
    const base = landingPageUrl('uu-dai-tet', 'https://ludy.vn');
    expect(base).toBe('https://ludy.vn/p/uu-dai-tet');
    expect(buildUtmUrl(base, {})).toBe(base);
    expect(
      buildUtmUrl(base, {
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'tet-2027',
        utmContent: 'banner-1',
        utmTerm: 'ke-toan',
      }),
    ).toBe('https://ludy.vn/p/uu-dai-tet?utm_source=facebook&utm_medium=cpc&utm_campaign=tet-2027&utm_content=banner-1&utm_term=ke-toan');
  });

  it('keeps VI/EN i18n parity, coworker placeholder rules, zero em dashes, and AI_FEATURE_NAMES wiring', () => {
    const viFlat = flattenStrings(vi.social.landingPages);
    const enFlat = flattenStrings(en.social.landingPages);
    expect(Object.keys(viFlat).sort()).toEqual(Object.keys(enFlat).sort());

    for (const [k, v] of [...Object.entries(viFlat), ...Object.entries(enFlat)]) {
      expect(v, `key ${k} must not contain em dash`).not.toContain('\u2014');
      expect(v.toLowerCase(), `key ${k} must not call Uy an assistant`).not.toContain('trợ lý');
      expect(v.toLowerCase(), `key ${k} must not call Uy an assistant`).not.toContain('assistant');
      expect(v, `key ${k} must use {coworker} instead of hardcoding Uy`).not.toMatch(/\bUy\b/);
      expect(v, `key ${k} must not add a Hỏi Uy chat button`).not.toMatch(/Hỏi\s+Uy|Ask\s+Uy/i);
    }

    expect(vi.nav.engageSidebar.socialLandingPages).toBeTruthy();
    expect(en.nav.engageSidebar.socialLandingPages).toBeTruthy();
    expect(vi.nav.socialLandingPages).toBeTruthy();
    expect(en.nav.socialLandingPages).toBeTruthy();
    expect(vi.social.providerLandingPage).toBeTruthy();
    expect(en.social.providerLandingPage).toBeTruthy();
    expect(vi.aiMeter.features.social_landing_page_draft).toBeTruthy();
    expect(en.aiMeter.features.social_landing_page_draft).toBeTruthy();

    expect(AGENTS_SRC).toContain("'social_landing_page_draft'");
    expect(PAGE_SRC).not.toMatch(/Hỏi\s+Uy|Ask\s+Uy/i);
    expect(PAGE_SRC).toContain("page.status !== 'published' && page.submissionCount === 0");
    expect(PAGE_SRC).toContain('confirmDeleteOpen');
    expect(PAGE_SRC).toContain("t('deleteConfirmTitle')");
  });
});
