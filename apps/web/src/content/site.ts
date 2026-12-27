// SPDX-License-Identifier: AGPL-3.0-only
// Links shared by both languages. Host-aware app URLs (app.ludy.vn vs app.ludy.so, with NEXT_PUBLIC_APP_URL override
// for self-hosted instances) live in src/lib/edition.ts (the owner moved the domains from crove.com to ludy.vn and
// ludy.so on 2026-10-30; ADR-0027).
export const GITHUB_URL = 'https://github.com/DOS/Ludy';
export const DOCS_URL = `${GITHUB_URL}#readme`;
export const MCP_GUIDE_URL = `${GITHUB_URL}/blob/main/docs/runbooks/mcp-connect-claude-chatgpt.md`;
export const SECURITY_URL = `${GITHUB_URL}/blob/main/SECURITY.md`;
export const LICENSE_URL = `${GITHUB_URL}/blob/main/LICENSE`;
export const SITE_URL = 'https://ludy.vn';

// The apps that have a page of their own (DESIGN.md 1.1 and 6.4), in the switcher's order (#3225, #3235, #8777, #8826),
// each with its one public path (the same in both languages; the language comes from the visitor's choice, see
// src/proxy.ts), the route of its English page inside the app (`enRoute`, which the proxy rewrites to and which is
// never a public address) and the module of the home page's dictionary that names it.
export const APP_PAGES = {
  teamwork: { path: '/cong-tac', enRoute: '/en/teamwork', module: 'notes' },
  finance: { path: '/ke-toan', enRoute: '/en/accounting', module: 'finance' },
  crm: { path: '/crm', enRoute: '/en/crm', module: 'crm' },
  marketing: { path: '/marketing', enRoute: '/en/marketing', module: 'marketing' },
  hr: { path: '/nhan-su', enRoute: '/en/hrm', module: 'hr' },
  sign: { path: '/esign', enRoute: '/en/esign', module: 'sign' },
} as const;
export type AppPageKey = keyof typeof APP_PAGES;
// Addresses of pages that no longer exist, with the page that took their place. A request for one is a permanent redirect
// (301), and so is the old /en twin of one (src/proxy.ts), so links, bookmarks and search results keep working. Ludy
// Engage split into Ludy CRM (/crm) and Ludy Marketing (/marketing) (#8777, #8826); Ludy Notes became Ludy Cộng tác
// (#3225, #3235).
export const RETIRED_PAGES: Readonly<Record<string, string>> = {
  '/engage': '/crm',
  '/notes': '/cong-tac',
};
export const appPagePath = (key: AppPageKey) => APP_PAGES[key].path;

// All 9 core apps surfaced on ludy.vn in landing grid order (matching APP_IDS in packages/kernel-contract/src/apps.ts).
export const CORE_APP_KEYS = ['finance', 'teamwork', 'crm', 'marketing', 'hr', 'sign', 'messenger', 'analytics', 'ai'] as const;
export type CoreAppKey = (typeof CORE_APP_KEYS)[number];

export function isAppPageKey(key: string): key is AppPageKey {
  return Object.hasOwn(APP_PAGES, key);
}

// Live, zero-404 destination for every core app in AppCards, ProductsMenu, and MobileMenu:
// dedicated product pages link to their canonical route, Ludy AI links to the on-page #agents section,
// and apps without a standalone marketing subpage yet route directly to the edition-aware sign-up URL.
export function appCardHref(key: CoreAppKey, { homeBase = '', signUpHref }: { homeBase?: string; signUpHref: string }): string {
  if (isAppPageKey(key)) return appPagePath(key);
  if (key === 'ai') return `${homeBase}#agents`;
  return signUpHref;
}

// Pages that are not an app: legal and support text. Same rule as the app pages (one public path for both languages, the
// English tree at `enRoute` behind the proxy). /privacy, /terms and /support are linked from the footer, the sitemap, the
// Chrome Web Store listing and AI connector directories (ludy.vn and ludy.so both serve this app); they are not app cards.
export const LEGAL_PAGES = {
  privacy: { path: '/privacy', enRoute: '/en/privacy' },
  terms: { path: '/terms', enRoute: '/en/terms' },
  support: { path: '/support', enRoute: '/en/support' },
} as const;
export type LegalPageKey = keyof typeof LEGAL_PAGES;
// The version of the privacy page and the day it took effect (ISO date). The copy of both languages shows them, and
// app-pages.test.ts checks that they do. Change them in the same commit as any change to what the page says.
export const PRIVACY_VERSION = '1.8';
export const PRIVACY_UPDATED = '2026-12-16';
// The version of the terms page and the day it took effect (ISO date). Change them in the same commit as any change to
// what the terms page says.
export const TERMS_VERSION = '1.0';
export const TERMS_UPDATED = '2026-12-15';
// Where a privacy request goes by email (deletion, export, questions): the address the owner gave on 2026-11-13. null hides the
// contact line, so a deployment of this site with no address shows none. Never invent one.
export const PRIVACY_CONTACT_EMAIL: string | null = 'hi@ludy.so';
// Who operates Ludy Cloud, as the privacy page names it: the English form of the legal name the owner gave on 2026-11-13. The
// Vietnamese page uses it too until the owner gives a Vietnamese registered name: change this one constant then. No address
// is shown, because none has been given.
export const PRIVACY_OPERATOR = 'DOS LTD';
