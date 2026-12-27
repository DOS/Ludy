// SPDX-License-Identifier: AGPL-3.0-only
import { ArrowRight, Check } from 'lucide-react';
import type { Dictionary } from '../../content/vi';
import { appCardHref, isAppPageKey } from '../../content/site';
import { appUrlsForEdition, type Edition } from '../../lib/edition';
import { Section, SectionHead } from './ui';
import { APP_LOGOS } from './app-logos';

export function AppCards({ dict, edition = 'vn' }: { dict: Dictionary; edition?: Edition }) {
  const { appCards } = dict;
  const { signUpUrl } = appUrlsForEdition(edition);

  return (
    <Section id="apps" labelledBy="apps-heading">
      <SectionHead id="apps-heading" title={appCards.title} lead={appCards.desc} />

      <div className="mt-10 grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
        {appCards.apps.map((app) => {
          const Logo = APP_LOGOS[app.key];
          const href = appCardHref(app.key, { signUpHref: signUpUrl });
          const ctaLabel = isAppPageKey(app.key) || app.key === 'ai' ? appCards.details : appCards.tryCta;
          return (
            <article
              key={app.key}
              className="group flex flex-col justify-between gap-6 rounded-2xl border border-line bg-surface p-7 transition-all duration-200 ease-out hover:-translate-y-0.5 hover:border-line-strong hover:shadow-lg motion-reduce:transform-none motion-reduce:transition-none motion-reduce:shadow-none"
            >
              <div className="space-y-5">
                <div className="flex items-center gap-3">
                  <span className="shrink-0"><Logo className="size-7" /></span>
                  <h3 className="text-lg font-semibold tracking-tight text-fg">{app.name}</h3>
                </div>
                <ul className="space-y-3 text-sm leading-relaxed text-muted">
                  {app.bullets.map((b, idx) => (
                    <li key={idx} className="flex items-start gap-2.5">
                      <Check className="mt-0.5 size-4 shrink-0 text-accent" strokeWidth={2.5} aria-hidden="true" />
                      <span>{b}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="flex items-center justify-between gap-3 border-t border-dashed border-line-strong pt-3">
                <a
                  href={href}
                  className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-fg transition-colors hover:text-accent"
                >
                  <span>{ctaLabel}</span>
                  <ArrowRight className="size-4 transition-transform duration-200 ease-out group-hover:translate-x-1 motion-reduce:transform-none motion-reduce:transition-none" aria-hidden="true" />
                </a>
                <span className="text-xs text-subtle">
                  {appCards.coworkerPrefix} <span className="text-muted">{app.coworker}</span>
                </span>
              </div>
            </article>
          );
        })}
      </div>
    </Section>
  );
}
