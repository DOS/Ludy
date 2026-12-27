// SPDX-License-Identifier: AGPL-3.0-only
// Eagerly bundled route transition skeleton shown whenever a lazy route takes longer than defaultPendingMs (#12395).
// Uses only the eager 'core' i18n namespace so it renders immediately without waiting for lazy locale chunks.
import { useTranslations } from 'use-intl';

export function RoutePendingSkeleton() {
  const t = useTranslations('common');

  return (
    <div
      data-testid="route-pending-skeleton"
      role="status"
      aria-busy="true"
      aria-label={t('loading')}
      className="mx-auto w-full max-w-none space-y-6 px-4 py-4 md:px-6 md:py-4"
    >
      <div aria-hidden="true" className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-2">
          <div className="h-6 w-48 rounded-md bg-muted animate-pulse motion-reduce:animate-none" />
          <div className="h-4 w-72 max-w-full rounded-md bg-muted/70 animate-pulse motion-reduce:animate-none" />
        </div>
        <div className="h-9 w-28 rounded-lg bg-muted animate-pulse motion-reduce:animate-none" />
      </div>

      <div aria-hidden="true" className="grid gap-4 sm:grid-cols-3">
        <div className="h-24 rounded-xl border border-border/60 bg-muted/40 animate-pulse motion-reduce:animate-none" />
        <div className="h-24 rounded-xl border border-border/60 bg-muted/40 animate-pulse motion-reduce:animate-none" />
        <div className="h-24 rounded-xl border border-border/60 bg-muted/40 animate-pulse motion-reduce:animate-none" />
      </div>

      <div aria-hidden="true" className="space-y-3 rounded-xl border border-border/60 bg-card/40 p-4">
        <div className="h-10 w-full rounded-lg bg-muted/60 animate-pulse motion-reduce:animate-none" />
        <div className="h-10 w-full rounded-lg bg-muted/50 animate-pulse motion-reduce:animate-none" />
        <div className="h-10 w-5/6 rounded-lg bg-muted/40 animate-pulse motion-reduce:animate-none" />
      </div>
    </div>
  );
}
