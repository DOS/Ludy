// SPDX-License-Identifier: AGPL-3.0-only
import type { Dictionary } from '../../content/vi';
import { DOCS_URL } from '../../content/site';
import { appUrlsForEdition, type Edition } from '../../lib/edition';
import { LANG_PARAM } from '../../lib/language';
import { MobileMenu } from './mobile-menu';
import { ProductsMenu } from './products-menu';
import { ThemeToggle } from './theme-toggle';
import { LudyMark } from './ui';

export function SiteHeader({ dict, linkToHome = false, edition = 'vn' }: { dict: Dictionary; linkToHome?: boolean; edition?: Edition }) {
  const { nav, appCards } = dict;
  const { signInUrl, signUpUrl } = appUrlsForEdition(edition);
  const home = '/';
  const base = linkToHome ? home : '';
  const allProductsHref = `${base}#apps`;
  const otherLang = dict.lang === 'vi' ? 'en' : 'vi';
  
  const sections = [
    { label: nav.openSource, href: `${base}#ma-nguon-mo` },
    { label: nav.pricing, href: `${base}#bang-gia` },
    { label: nav.docs, href: DOCS_URL },
  ];
  return (
    <header className="sticky top-[env(safe-area-inset-top,0px)] z-40 border-b border-line bg-bg">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:text-sm">
        {nav.skip}
      </a>
      <div className="wrap flex h-16 items-center gap-6">
        <a href={home} className="flex shrink-0 items-center gap-2 whitespace-nowrap text-fg" aria-label="Ludy">
          <LudyMark className="size-6" />
          <span className="font-display text-lg font-semibold tracking-[-0.01em]">Ludy</span>
        </a>
        <nav aria-label={nav.label} className="hidden items-center gap-1 lg:flex">
          <ProductsMenu
            label={nav.product}
            mega={nav.mega}
            apps={appCards.apps}
            signUpHref={signUpUrl}
            allHref={allProductsHref}
            homeBase={base}
          />
          {sections.map(({ label, href }) => (
            <a key={href} href={href} className="rounded-md px-3 py-2 text-sm whitespace-nowrap text-muted transition-colors hover:bg-surface-2 hover:text-fg">
              {label}
            </a>
          ))}
        </nav>
        <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
          <a
            href={`?${LANG_PARAM}=${otherLang}`}
            rel="nofollow"
            title={nav.otherLangLabel}
            className="inline-flex h-9 shrink-0 items-center rounded-md px-2 text-xs font-semibold whitespace-nowrap text-muted transition-colors hover:bg-surface-2 hover:text-fg"
          >
            <span lang={otherLang}>{nav.otherLang}</span>
            <span className="sr-only">, {nav.otherLangLabel}</span>
          </a>
          <ThemeToggle toLight={nav.toLight} toDark={nav.toDark} />
          <a href={signInUrl} className="hidden h-9 items-center rounded-md px-3 text-sm whitespace-nowrap text-muted transition-colors hover:bg-surface-2 hover:text-fg sm:inline-flex">
            {nav.signIn}
          </a>
          <a href={signUpUrl} className="hidden h-9 items-center rounded-md bg-accent px-3 text-sm font-medium whitespace-nowrap text-accent-fg transition-colors hover:bg-accent/90 sm:inline-flex">
            {nav.cta}
          </a>
          <MobileMenu
            productsLabel={nav.product}
            apps={appCards.apps}
            allProductsHref={allProductsHref}
            allProductsLabel={nav.viewAllProducts}
            signUpHref={signUpUrl}
            homeBase={base}
            links={[
              ...sections,
              { label: nav.signIn, href: signInUrl, mobileOnly: true },
              { label: nav.cta, href: signUpUrl, mobileOnly: true },
            ]}
            openLabel={nav.openMenu}
            closeLabel={nav.closeMenu}
          />
        </div>
      </div>
    </header>
  );
}
