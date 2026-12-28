// SPDX-License-Identifier: AGPL-3.0-only
// The app pages (/ke-toan, /en/accounting, and the pages that follow): each is listed once in content/site.ts and then
// found everywhere it must be, in both languages: the sitemap with its hreflang twin, a card of the home page, the
// footer, its own title and description, and the copy of both languages in step. The rendered pages are checked in
// a11y.spec.ts (axe, language) and perf.spec.ts (budget).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import sitemap from '../src/app/sitemap';
import { accountingEn } from '../src/content/accounting-en';
import { accountingVi } from '../src/content/accounting-vi';
import type { AppPageCopy } from '../src/content/app-page';
import { crmEn } from '../src/content/crm-en';
import { crmVi } from '../src/content/crm-vi';
import { en } from '../src/content/en';
import { esignEn } from '../src/content/esign-en';
import { esignVi } from '../src/content/esign-vi';
import { accountingGlobalEn, globalEn } from '../src/content/global-en';
import { hrmEn } from '../src/content/hrm-en';
import { hrmVi } from '../src/content/hrm-vi';
import { marketingEn } from '../src/content/marketing-en';
import { marketingVi } from '../src/content/marketing-vi';
import type { PrivacyBlock, PrivacyCopy } from '../src/content/privacy';
import { privacyEn } from '../src/content/privacy-en';
import { privacyVi } from '../src/content/privacy-vi';
import { APP_PAGES, LEGAL_PAGES, PRIVACY_CONTACT_EMAIL, PRIVACY_OPERATOR, PRIVACY_UPDATED, PRIVACY_VERSION, RETIRED_PAGES, SITE_URL, TERMS_UPDATED, TERMS_VERSION, appCardHref, appPagePath, type AppPageKey } from '../src/content/site';
import type { SupportBlock } from '../src/content/support';
import { supportEn } from '../src/content/support-en';
import { supportVi } from '../src/content/support-vi';
import type { TermsBlock } from '../src/content/terms';
import { termsEn } from '../src/content/terms-en';
import { termsVi } from '../src/content/terms-vi';
import { teamworkEn } from '../src/content/teamwork-en';
import { teamworkVi } from '../src/content/teamwork-vi';
import { vi } from '../src/content/vi';

const COPY: Record<AppPageKey, { vi: AppPageCopy; en: AppPageCopy }> = {
  teamwork: { vi: teamworkVi, en: teamworkEn },
  finance: { vi: accountingVi, en: accountingEn },
  crm: { vi: crmVi, en: crmEn },
  marketing: { vi: marketingVi, en: marketingEn },
  hr: { vi: hrmVi, en: hrmEn },
  sign: { vi: esignVi, en: esignEn },
};
const KEYS = Object.keys(APP_PAGES) as AppPageKey[];
const app = join(import.meta.dirname, '..', 'src', 'app');

describe('app pages', () => {
  it('have copy in both languages, for every entry of the list and nothing else', () => {
    expect(Object.keys(COPY).sort()).toEqual([...KEYS].sort());
  });

  it('live under their own route, with their own social preview image, in each language', () => {
    for (const key of KEYS) {
      const { path: viPath, enRoute: enPath }: { path: string; enRoute: string } = APP_PAGES[key];
      expect(viPath.startsWith('/') && !viPath.startsWith('/en/') && viPath !== '/en').toBe(true);
      expect(enPath.startsWith('/en/')).toBe(true);
      for (const [group, path] of [['(vi)', viPath], ['(en)', enPath]] as const) {
        const dir = join(app, group, ...path.split('/').filter(Boolean));
        expect(existsSync(join(dir, 'page.tsx')), `${path} page`).toBe(true);
        expect(existsSync(join(dir, 'opengraph-image.tsx')), `${path} opengraph-image`).toBe(true);
      }
    }
  });

  it('keep every retired address pointing at a live page, and out of the sitemap', async () => {
    const live = new Set<string>(KEYS.map((key) => APP_PAGES[key].path));
    const entries = await sitemap();
    for (const [from, to] of Object.entries(RETIRED_PAGES)) {
      expect(live.has(to), `${from} leads to ${to}`).toBe(true);
      expect(live.has(from), `${from} is retired`).toBe(false);
      expect(entries.map((entry) => entry.url)).not.toContain(`${SITE_URL}${from}`);
    }
  });

  it('are in the sitemap once, at the one address of both languages, with no /en entry and no alternates', async () => {
    const entries = await sitemap();
    expect(entries.map((entry) => entry.url).sort()).toEqual([`${SITE_URL}/`, ...KEYS.map((key) => `${SITE_URL}${APP_PAGES[key].path}`), ...Object.values(LEGAL_PAGES).map((page) => `${SITE_URL}${page.path}`)].sort());
    for (const entry of entries) {
      expect(entry.url, entry.url).not.toMatch(/\/en(\/|$)/);
      expect(entry.alternates, entry.url).toBeUndefined();
    }
  });

  it('each have a title that names the product, and a description, of their own', () => {
    const titles = new Set<string>([vi.meta.title, en.meta.title]);
    for (const key of KEYS) {
      for (const lang of ['vi', 'en'] as const) {
        const copy = COPY[key][lang];
        const name = (lang === 'vi' ? vi : en).modules[APP_PAGES[key].module].name;
        expect(copy.appName, `${key} ${lang}`).toBe(name);
        expect(copy.meta.title, `${key} ${lang}`).toMatch(new RegExp(`^${name}: `));
        expect(copy.meta.description.length, `${key} ${lang}`).toBeGreaterThan(80);
        expect(copy.meta.description.length, `${key} ${lang}`).toBeLessThanOrEqual(320);
        expect(titles.has(copy.meta.title), `${key} ${lang} title is new`).toBe(false);
        titles.add(copy.meta.title);
        expect(copy.faq.items.length, `${key} ${lang} FAQ`).toBeGreaterThanOrEqual(3);
        expect(copy.faq.items.length, `${key} ${lang} FAQ`).toBeLessThanOrEqual(6);
      }
    }
  });

  it('have the same groups, points and questions in both languages', () => {
    for (const key of KEYS) {
      const { vi: a, en: b } = COPY[key];
      expect(b.groups.items.length).toBe(a.groups.items.length);
      a.groups.items.forEach((group, i) => expect(b.groups.items[i]?.points.length, `${key} group ${i}`).toBe(group.points.length));
      expect(b.faq.items.length).toBe(a.faq.items.length);
      expect(b.how.steps.length).toBe(a.how.steps.length);
      expect(b.soon?.items.length).toBe(a.soon?.items.length);
    }
  });

  it('say no dash, no hype word and nothing about an unapproved price (DESIGN.md 10, #7748)', () => {
    for (const key of KEYS) {
      for (const lang of ['vi', 'en'] as const) {
        const text = JSON.stringify(COPY[key][lang]);
        expect(text, `${key} ${lang}`).not.toMatch(/[–—]/);
        expect(text.toLowerCase(), `${key} ${lang}`).not.toMatch(/siêu|đột phá|supercharge|revolution|game-chang|\bmiễn phí\b.*\bgói\b|\$\d/);
        // Owner decision 2026-12-09 (#7748, ADR-0027) approved publishing Ads VND/month pricing on /marketing.
        if (key !== 'marketing') {
          expect(text.toLowerCase(), `${key} ${lang}`).not.toMatch(/\d+\s?(?:₫|vnd)\s?\/\s?(?:tháng|month)/);
        }
      }
    }
  });

  it('publishes transparent Ludy Marketing Ads pricing in both languages as a pure Server Component (#7748)', () => {
    expect(marketingVi.pricing.cloud.tiers).toHaveLength(3);
    expect(marketingEn.pricing.cloud.tiers).toHaveLength(3);
    expect(marketingVi.pricing.cloud.items).toHaveLength(marketingEn.pricing.cloud.items.length);
    expect(marketingVi.pricing.selfHost.items).toHaveLength(marketingEn.pricing.selfHost.items.length);
    expect(marketingVi.pricing.selfHost.tag).toBe('AGPL-3.0');
    expect(marketingEn.pricing.selfHost.tag).toBe('AGPL-3.0');

    for (const [lang, pricing] of [
      ['vi', marketingVi.pricing],
      ['en', marketingEn.pricing],
    ] as const) {
      const text = JSON.stringify(pricing);
      expect(text, `${lang} 0 VND`).toContain('0 VND');
      expect(text, `${lang} 3%`).toContain('3%');
      expect(text, `${lang} 5M cap`).toMatch(/5[.,]000[.,]000 VND/);
      expect(text, `${lang} AGPL-3.0`).toContain('AGPL-3.0');
      expect(text, `${lang} pilot note`).toContain('DOS.Me');
    }

    const pageSource = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'apps', 'marketing-page.tsx'), 'utf8');
    expect(pageSource).toContain('pricing={<EngagePricing copy={copy.pricing} />}');

    const pricingSource = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'apps', 'engage-pricing.tsx'), 'utf8');
    expect(pricingSource.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(pricingSource).not.toContain("'use client'");
    expect(pricingSource).not.toContain('"use client"');
    expect(pricingSource).toContain('min-h-11');
  });

  it('does not claim 2FA protects locking an accounting period (#13470)', () => {
    const viFaq = accountingVi.faq.items.find((item) => /xác thực/i.test(item.q));
    expect(viFaq).toBeDefined();
    expect(viFaq!.a).toMatch(/duyệt ghi sổ/);
    expect(viFaq!.a).toMatch(/mở khóa/);
    expect(viFaq!.a).toMatch(/không yêu cầu.*2FA/i);

    const viTexts = [JSON.stringify(accountingVi), JSON.stringify(vi)];
    const badVi = /(?<!mở\s+)khóa\s+(?:kỳ|sổ)(?:\s+(?:kế\s+toán|từng\s+tháng|tháng))?\s+(?:hỗ\s+trợ|cần|yêu\s+cầu|có|bằng|được\s+bảo\s+vệ\s+bởi)\s+(?:xác\s+thực\s+hai\s+lớp|2fa)/i;
    for (const text of viTexts) {
      expect(text).not.toMatch(/duyệt\s+ghi\s+sổ\s+và\s+khóa\s+(?:kỳ|sổ)/i);
      expect(text).not.toMatch(badVi);
    }

    const enTexts = [JSON.stringify(accountingEn), JSON.stringify(accountingGlobalEn), JSON.stringify(en), JSON.stringify(globalEn)];
    const badEn = /\b(?:lock(?:ing)?\s+(?:a\s+|an\s+|the\s+|closed\s+)?(?:periods?|months?)|(?:period|monthly)\s+locks?)(?:\s+in\s+order)?\s+(?:is\s+protected\s+by|with|using|requires?|needs?|via)\s+(?:2fa|two-factor|mfa|step-up)\b/i;
    for (const text of enTexts) {
      expect(text).not.toMatch(badEn);
    }
  });

  it('are linked from the home page card and the footer in each language', () => {
    const footer = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'landing', 'site-footer.tsx'), 'utf8');
    // The footer lists every page from the registry; the home page's app cards (components/landing/app-cards.tsx) name theirs in the copy, so
    // every page has a card in each language, and the card component links it through the registry.
    expect(footer).toContain('Object.keys(APP_PAGES)');
    const cards = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'landing', 'app-cards.tsx'), 'utf8');
    expect(cards).toContain('appCardHref(app.key');
    for (const key of KEYS) expect(appCardHref(key, { signUpHref: 'https://app.ludy.vn/login?mode=signup' }), key).toBe(appPagePath(key));
    for (const dict of [vi, en]) for (const key of KEYS) expect(dict.appCards.apps.some((item) => item.key === key), `${dict.lang} ${key}`).toBe(true);
  });
});

// The privacy page (/privacy): the address the Chrome Web Store listing of the Ludy extension links. ludy.vn and ludy.so
// both serve this app, so the one path works on both hosts (no host check in src/proxy.ts).
const textOf = (copy: PrivacyCopy) => JSON.stringify(copy);
// Every string of the copy on its own line, so a pattern can look for punctuation without meeting the JSON's own.
const stringsOf = (value: unknown): string[] => (typeof value === 'string' ? [value] : value !== null && typeof value === 'object' ? Object.values(value).flatMap(stringsOf) : []);
const blockCount = (block: PrivacyBlock) => (block.kind === 'p' ? 1 : block.kind === 'list' ? block.items.length : block.rows.length);

describe('privacy page', () => {
  it('lives at /privacy and /en/privacy, each with its own social preview image', () => {
    expect(LEGAL_PAGES.privacy.path).toBe('/privacy');
    expect(LEGAL_PAGES.privacy.enRoute).toBe('/en/privacy');
    for (const dir of [join(app, '(vi)', 'privacy'), join(app, '(en)', 'en', 'privacy')]) {
      expect(existsSync(join(dir, 'page.tsx')), dir).toBe(true);
      expect(existsSync(join(dir, 'opengraph-image.tsx')), dir).toBe(true);
    }
  });

  it('is in the sitemap once, at the public address, and is linked from the footer in both languages', async () => {
    expect((await sitemap()).filter((entry) => entry.url === `${SITE_URL}/privacy`)).toHaveLength(1);
    const footer = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'landing', 'site-footer.tsx'), 'utf8');
    expect(footer).toContain('LEGAL_PAGES.privacy.path');
    expect(vi.footer.privacy.length).toBeGreaterThan(0);
    expect(en.footer.privacy.length).toBeGreaterThan(0);
  });

  it('has the same sections, lists, tables and rows in both languages', () => {
    expect(privacyEn.sections.map((section) => section.id)).toEqual(privacyVi.sections.map((section) => section.id));
    privacyVi.sections.forEach((section, i) => {
      const twin = privacyEn.sections[i]!;
      expect(twin.blocks.map((block) => block.kind), section.id).toEqual(section.blocks.map((block) => block.kind));
      expect(twin.blocks.map(blockCount), section.id).toEqual(section.blocks.map(blockCount));
    });
  });

  it('covers the extension, MCP/OAuth 2.1, and optional GA4 website analytics disclosure', () => {
    expect(privacyVi.sections.map((section) => section.id)).toEqual(['summary', 'extension', 'storage', 'readers', 'transcription', 'retention', 'rights', 'cloud', 'mcp', 'website-analytics', 'changes']);
    const vietnamese = textOf(privacyVi);
    const english = textOf(privacyEn);
    for (const must of ['app.ludy.vn', '30 ngày', '7 ngày', '12 tháng', '90 ngày', 'Ghi cả video', 'thiết bị đã kết nối', 'không bán dữ liệu', 'không theo dõi', 'scripting', 'meet.google.com', '*.zoom.us', 'teams.microsoft.com', 'teams.live.com', 'ludy.read', 'Anthropic', 'OpenAI', '2.000 dòng', '89 ngày', 'Bảng lương', 'tài khoản ngân hàng', 'ghi chú riêng', 'Google Analytics 4', 'ludy.vn', 'ludy.so', 'docker compose up', 'NEXT_PUBLIC_GA_MEASUREMENT_ID']) expect(vietnamese.toLowerCase(), must).toContain(must.toLowerCase());
    for (const must of ['app.ludy.vn', '30 days', '7 days', '12 months', '90 days', 'Record video too', 'connected devices', 'does not sell data', 'track you', 'scripting', 'meet.google.com', '*.zoom.us', 'teams.microsoft.com', 'teams.live.com', 'ludy.read', 'Anthropic', 'OpenAI', '2,000 rows', '89 days', 'Salaries', 'bank account records', 'member-private notes', 'Google Analytics 4', 'ludy.vn', 'ludy.so', 'docker compose up', 'NEXT_PUBLIC_GA_MEASUREMENT_ID']) expect(english.toLowerCase(), must).toContain(must.toLowerCase());
  });

  it('shows the version and the day, and says the policy is under review, in both languages', () => {
    expect(PRIVACY_VERSION).toMatch(/^\d+\.\d+$/);
    expect(PRIVACY_UPDATED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const [y, m, d] = PRIVACY_UPDATED.split('-') as [string, string, string];
    expect(privacyVi.versionLine).toContain(`Phiên bản ${PRIVACY_VERSION}`);
    expect(privacyVi.versionLine).toContain(`${d}/${m}/${y}`);
    expect(privacyEn.versionLine).toContain(`Version ${PRIVACY_VERSION}`);
    expect(privacyEn.versionLine).toContain(`${Number(d)} ${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][Number(m) - 1]} ${y}`);
    expect(privacyVi.reviewNotice).toMatch(/đang được rà soát và có thể được cập nhật/);
    expect(privacyEn.reviewNotice).toMatch(/being reviewed and may be updated/);
  });

  it('holds no placeholder, no dash and no value the repository does not have', () => {
    for (const [lang, copy] of [['vi', privacyVi], ['en', privacyEn]] as const) {
      const text = stringsOf(copy).join('\n');
      expect(text, lang).not.toMatch(/[–—]/);
      // No bracketed fill-in, no to-do marker, no ellipsis stand-in.
      expect(text, lang).not.toMatch(/\[[^\]]*\]|\bTODO\b|\bTBD\b|\bXXX\b|\.\.\./);
      // No email address, no phone number and no street address was given to write here: the contact line comes from PRIVACY_CONTACT_EMAIL alone.
      expect(text, lang).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
      expect(text.toLowerCase(), lang).not.toMatch(/siêu|đột phá|supercharge|revolution|game-chang/);
    }
  });

  it('has a title and a description of its own, in length for a search result', () => {
    const titles = new Set<string>([vi.meta.title, en.meta.title]);
    for (const copy of [privacyVi, privacyEn]) {
      expect(titles.has(copy.meta.title)).toBe(false);
      titles.add(copy.meta.title);
      expect(copy.meta.description.length).toBeGreaterThan(80);
      expect(copy.meta.description.length).toBeLessThanOrEqual(320);
    }
  });

  it('names the operator and the owner-given contact email, and shows no address', () => {
    expect(PRIVACY_OPERATOR).toBe('DOS LTD');
    expect(PRIVACY_CONTACT_EMAIL).toMatch(/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/);
    // The operator is read from the one constant by both languages (no name typed into a string), so the Vietnamese registered name is a one-line change.
    for (const file of ['privacy-vi.ts', 'privacy-en.ts']) {
      const source = readFileSync(join(import.meta.dirname, '..', 'src', 'content', file), 'utf8');
      expect(source, file).toContain('${PRIVACY_OPERATOR}');
      expect(source, file).not.toContain('DOS LTD');
    }
    expect(textOf(privacyVi)).not.toMatch(/địa chỉ trụ sở|trụ sở chính/i);
  });

  it('shows the contact line as a mailto link only when an address is set, so a page is never published with an invented one', () => {
    const page = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'privacy-page.tsx'), 'utf8');
    expect(page).toContain('contactEmail !== null');
    expect(page).toContain('href={`mailto:${contactEmail}`}');
    expect(page).toContain("contactEmail = PRIVACY_CONTACT_EMAIL");
  });
});

const simpleBlockCount = (block: TermsBlock | SupportBlock) => (block.kind === 'p' ? 1 : block.items.length);

describe('terms page', () => {
  it('lives at /terms and /en/terms, each with its own social preview image', () => {
    expect(LEGAL_PAGES.terms.path).toBe('/terms');
    expect(LEGAL_PAGES.terms.enRoute).toBe('/en/terms');
    for (const dir of [join(app, '(vi)', 'terms'), join(app, '(en)', 'en', 'terms')]) {
      expect(existsSync(join(dir, 'page.tsx')), dir).toBe(true);
      expect(existsSync(join(dir, 'opengraph-image.tsx')), dir).toBe(true);
    }
  });

  it('is in the sitemap once, at the public address, and is linked from the footer in both languages', async () => {
    expect((await sitemap()).filter((entry) => entry.url === `${SITE_URL}/terms`)).toHaveLength(1);
    const footer = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'landing', 'site-footer.tsx'), 'utf8');
    expect(footer).toContain('LEGAL_PAGES.terms.path');
    expect(vi.footer.terms.length).toBeGreaterThan(0);
    expect(en.footer.terms.length).toBeGreaterThan(0);
  });

  it('has the same sections and blocks in both languages', () => {
    expect(termsEn.sections.map((section) => section.id)).toEqual(termsVi.sections.map((section) => section.id));
    termsVi.sections.forEach((section, i) => {
      const twin = termsEn.sections[i]!;
      expect(twin.blocks.map((block) => block.kind), section.id).toEqual(section.blocks.map((block) => block.kind));
      expect(twin.blocks.map(simpleBlockCount), section.id).toEqual(section.blocks.map(simpleBlockCount));
    });
  });

  it('shows the version and the day, and says the terms are under review, in both languages', () => {
    expect(TERMS_VERSION).toMatch(/^\d+\.\d+$/);
    expect(TERMS_UPDATED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const [y, m, d] = TERMS_UPDATED.split('-') as [string, string, string];
    expect(termsVi.versionLine).toContain(`Phiên bản ${TERMS_VERSION}`);
    expect(termsVi.versionLine).toContain(`${d}/${m}/${y}`);
    expect(termsEn.versionLine).toContain(`Version ${TERMS_VERSION}`);
    expect(termsEn.versionLine).toContain(`${Number(d)} ${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][Number(m) - 1]} ${y}`);
    expect(termsVi.reviewNotice).toMatch(/đang được rà soát và có thể được cập nhật/);
    expect(termsEn.reviewNotice).toMatch(/being reviewed and may be updated/);
  });

  it('holds no placeholder, no dash, no invented email, and reads operator from PRIVACY_OPERATOR', () => {
    for (const [lang, copy] of [['vi', termsVi], ['en', termsEn]] as const) {
      const text = stringsOf(copy).join('\n');
      expect(text, lang).not.toMatch(/[–—]/);
      expect(text, lang).not.toMatch(/\[[^\]]*\]|\bTODO\b|\bTBD\b|\bXXX\b|\.\.\./);
      expect(text, lang).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
      expect(copy.meta.description.length, lang).toBeGreaterThan(80);
      expect(copy.meta.description.length, lang).toBeLessThanOrEqual(320);
    }
    for (const file of ['terms-vi.ts', 'terms-en.ts']) {
      const source = readFileSync(join(import.meta.dirname, '..', 'src', 'content', file), 'utf8');
      expect(source, file).toContain('${PRIVACY_OPERATOR}');
      expect(source, file).not.toContain('DOS LTD');
    }
    const page = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'terms-page.tsx'), 'utf8');
    expect(page).toContain('contactEmail !== null');
    expect(page).toContain('href={`mailto:${contactEmail}`}');
    expect(page).toContain('contactEmail = PRIVACY_CONTACT_EMAIL');
  });
});

describe('support page', () => {
  it('lives at /support and /en/support, each with its own social preview image', () => {
    expect(LEGAL_PAGES.support.path).toBe('/support');
    expect(LEGAL_PAGES.support.enRoute).toBe('/en/support');
    for (const dir of [join(app, '(vi)', 'support'), join(app, '(en)', 'en', 'support')]) {
      expect(existsSync(join(dir, 'page.tsx')), dir).toBe(true);
      expect(existsSync(join(dir, 'opengraph-image.tsx')), dir).toBe(true);
    }
  });

  it('is in the sitemap once, at the public address, and is linked from the footer in both languages', async () => {
    expect((await sitemap()).filter((entry) => entry.url === `${SITE_URL}/support`)).toHaveLength(1);
    const footer = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'landing', 'site-footer.tsx'), 'utf8');
    expect(footer).toContain('LEGAL_PAGES.support.path');
    expect(vi.footer.support.length).toBeGreaterThan(0);
    expect(en.footer.support.length).toBeGreaterThan(0);
  });

  it('has the same sections, blocks and links in both languages', () => {
    expect(supportEn.sections.map((section) => section.id)).toEqual(supportVi.sections.map((section) => section.id));
    supportVi.sections.forEach((section, i) => {
      const twin = supportEn.sections[i]!;
      expect(twin.blocks.map((block) => block.kind), section.id).toEqual(section.blocks.map((block) => block.kind));
      expect(twin.blocks.map(simpleBlockCount), section.id).toEqual(section.blocks.map(simpleBlockCount));
      expect((twin.links ?? []).map((item) => item.kind), section.id).toEqual((section.links ?? []).map((item) => item.kind));
    });
  });

  it('holds no placeholder, no dash, no invented email, and reads operator and email from site constants', () => {
    for (const [lang, copy] of [['vi', supportVi], ['en', supportEn]] as const) {
      const text = stringsOf(copy).join('\n');
      expect(text, lang).not.toMatch(/[–—]/);
      expect(text, lang).not.toMatch(/\[[^\]]*\]|\bTODO\b|\bTBD\b|\bXXX\b|\.\.\./);
      expect(text, lang).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
      expect(copy.meta.description.length, lang).toBeGreaterThan(80);
      expect(copy.meta.description.length, lang).toBeLessThanOrEqual(320);
    }
    for (const file of ['support-vi.ts', 'support-en.ts']) {
      const source = readFileSync(join(import.meta.dirname, '..', 'src', 'content', file), 'utf8');
      expect(source, file).toContain('${PRIVACY_OPERATOR}');
      expect(source, file).not.toContain('DOS LTD');
    }
    const page = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'support-page.tsx'), 'utf8');
    expect(page).toContain('contactEmail !== null');
    expect(page).toContain('href={`mailto:${contactEmail}`}');
    expect(page).toContain('contactEmail = PRIVACY_CONTACT_EMAIL');
    expect(page).toContain('MCP_GUIDE_URL');
  });
});
