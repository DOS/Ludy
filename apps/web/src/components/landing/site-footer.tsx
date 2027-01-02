import type { Dictionary } from '../../content/vi';
import { APP_PAGES, appPagePath, DOCS_URL, GITHUB_URL, LEGAL_PAGES, LICENSE_URL, SECURITY_URL, type AppPageKey } from '../../content/site';
import { appUrlsForEdition, type Edition } from '../../lib/edition';
import { LudyMark } from './ui';

export function SiteFooter({ dict, edition = 'vn' }: { dict: Dictionary; edition?: Edition }) {
  const { footer, nav } = dict;
  const { signInUrl } = appUrlsForEdition(edition);
  const copyright = footer.copyright.replace(/\b\d{4}\b/, String(new Date().getUTCFullYear()));
  return (
    <footer className="border-t border-line pt-12 pb-[max(3rem,env(safe-area-inset-bottom,0px))]">
      <div className="wrap flex flex-col gap-8 md:flex-row md:items-start md:justify-between">
        <div className="max-w-[40ch]">
          <div className="flex items-center gap-2">
            <LudyMark className="size-5" />
            <span className="font-display font-semibold">Ludy</span>
          </div>
          <p className="mt-3 text-sm text-muted">{footer.tagline}</p>
        </div>
        <nav aria-label={footer.navLabel} className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
          {(Object.keys(APP_PAGES) as AppPageKey[]).map((key) => (
            <a key={key} href={appPagePath(key)} className="text-muted hover:text-fg">
              {dict.modules[APP_PAGES[key].module].name}
            </a>
          ))}
          <a href={signInUrl} className="text-muted hover:text-fg">
            {nav.signIn}
          </a>
          <a href={GITHUB_URL} className="text-muted hover:text-fg">
            {footer.github}
          </a>
          <a href={DOCS_URL} className="text-muted hover:text-fg">
            {footer.docs}
          </a>
          <a href={SECURITY_URL} className="text-muted hover:text-fg">
            {footer.security}
          </a>
          <a href={LEGAL_PAGES.privacy.path} className="text-muted hover:text-fg">
            {footer.privacy}
          </a>
          <a href={LEGAL_PAGES.terms.path} className="text-muted hover:text-fg">
            {footer.terms}
          </a>
          <a href={LEGAL_PAGES.support.path} className="text-muted hover:text-fg">
            {footer.support}
          </a>
          <a href={LICENSE_URL} className="text-muted hover:text-fg">
            AGPL-3.0
          </a>
        </nav>
      </div>
      <div className="wrap mt-10 flex flex-col gap-1 text-xs text-subtle sm:flex-row sm:justify-between">
        <span>{copyright}</span>
        <span>{footer.license}</span>
      </div>
    </footer>
  );
}
