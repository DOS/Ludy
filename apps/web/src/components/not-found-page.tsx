// SPDX-License-Identifier: AGPL-3.0-only
import { getDictionary } from '../content/global-en';
import { NOT_FOUND_COPY } from '../content/not-found';
import { appUrlsForEdition, type Edition } from '../lib/edition';
import type { Lang } from '../lib/language';
import { SiteFooter } from './landing/site-footer';
import { SiteHeader } from './landing/site-header';
import { ButtonLink, Chip, LudyMark } from './landing/ui';

export function NotFoundPage({ lang, edition = 'vn' }: { lang: Lang; edition?: Edition }) {
  const dict = getDictionary(lang, edition);
  const copy = NOT_FOUND_COPY[lang];
  const { signInUrl } = appUrlsForEdition(edition);

  return (
    <>
      <SiteHeader dict={dict} linkToHome edition={edition} />
      <main id="main" className="flex min-h-[60vh] items-center py-20 sm:py-28">
        <div className="wrap">
          <div className="mx-auto max-w-[46ch] text-center">
            <div className="inline-flex items-center justify-center">
              <LudyMark className="size-10" />
            </div>
            <div className="mt-6 flex justify-center">
              <Chip tone="accent" className="font-mono">
                404
              </Chip>
            </div>
            <h1 className="mt-4 font-display text-[2rem] leading-[1.15] font-semibold tracking-[-0.025em] text-fg sm:text-4xl">
              {copy.title}
            </h1>
            <p className="mt-4 text-base text-muted sm:text-lg">{copy.body}</p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <ButtonLink href="/" variant="primary" className="min-h-11 sm:min-h-10">
                {copy.home}
              </ButtonLink>
              <ButtonLink href="/#bang-gia" variant="secondary" className="min-h-11 sm:min-h-10">
                {copy.pricing}
              </ButtonLink>
              <ButtonLink href={signInUrl} variant="secondary" className="min-h-11 sm:min-h-10">
                {dict.nav.signIn}
              </ButtonLink>
            </div>
          </div>
        </div>
      </main>
      <SiteFooter dict={dict} edition={edition} />
    </>
  );
}
