// SPDX-License-Identifier: AGPL-3.0-only
// The deterministic 7-day comparison note on the Ads screen (#2220, upgraded #13894): scannable per-currency cards
// with side-by-side platform breakdowns (Meta, Google, sandbox), signed spend and cost-per-result deltas, and a
// highlighted top-mover card with a direct >= 44px mobile jump link to that ad account. Worked out from stored
// figures with fixed rules and no model.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { adProviderName, isSandboxProvider, signedMoney } from '../lib/ads.ts';
import { weeklySpendDeltaTone } from '../lib/ads-overview.ts';
import { weeklyPlatformLine, weeklySkippedLine, weeklyTopMoverLine, weeklyWindowLine } from '../lib/ads-weekly-note.ts';
import { orpc } from '../lib/api.ts';
import { CardSkeleton } from './ui.tsx';

export function AdsWeeklyNoteCard({ slug }: { slug?: string | undefined }) {
  const t = useTranslations('ads.weeklyNote');
  const root = useTranslations();
  const f = useFormat();
  const notes = useQuery(orpc.ads.weeklyNote.queryOptions());
  if (notes.isPending) return <CardSkeleton />;
  if (notes.isError) {
    return (
      <div className="flex flex-wrap items-center gap-3" role="status">
        <p className="text-sm text-muted-foreground">{t('error')}</p>
        <Button type="button" variant="outline" size="sm" loading={notes.isRefetching} onClick={() => void notes.refetch()}>
          {t('retry')}
        </Button>
      </div>
    );
  }
  const list = notes.data;
  if (list.length === 0) return null;
  return (
    <section aria-labelledby="ads-weekly-note-title" className="min-w-0 space-y-3" data-testid="ads-weekly-note-card">
      <div className="space-y-1">
        <h2 id="ads-weekly-note-title" className="text-base font-semibold text-foreground">
          {t('title')}
        </h2>
        <p className="text-sm text-muted-foreground">{t('hint')}</p>
      </div>
      <div className="space-y-3">
        {list.map((note) => {
          const skipped = weeklySkippedLine(root, note);
          const money = (value: string) => f.money(value, note.currency);
          return (
            <Card key={note.currency} className="block min-w-0 space-y-3 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{note.currency}</Badge>
                <Badge variant="secondary" className="tabular-nums font-medium">
                  {t('spendDeltaLabel', { delta: signedMoney(note.spendDelta, money) })}
                </Badge>
              </div>
              <p className="text-sm font-medium text-foreground break-words">{weeklyWindowLine(root, f, note)}</p>
              <ul className="grid gap-2 sm:grid-cols-2" role="list">
                {note.platforms.map((platform) => {
                  const provider = isSandboxProvider(platform.provider) ? root('ads.sandboxBadge') : adProviderName(platform.provider);
                  const cprTone = platform.cprDelta === null ? 'neutral' : weeklySpendDeltaTone(platform.cprDelta);
                  return (
                    <li
                      key={platform.provider}
                      className="min-w-0 space-y-1.5 rounded-lg border border-border bg-muted/20 p-3"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className="font-normal">
                          {provider}
                        </Badge>
                        <Badge variant="secondary" className="tabular-nums font-normal">
                          {signedMoney(platform.spendDelta, money)}
                        </Badge>
                        {platform.cprDelta !== null && (
                          <Badge
                            variant={cprTone === 'negative' ? 'success' : cprTone === 'positive' ? 'destructive' : 'secondary'}
                            className="tabular-nums font-normal"
                          >
                            {t('cprDeltaLabel', { delta: signedMoney(platform.cprDelta, money) })}
                          </Badge>
                        )}
                      </div>
                      <p className="text-sm leading-relaxed text-foreground break-words">
                        {weeklyPlatformLine(root, f, note.currency, platform)}
                      </p>
                    </li>
                  );
                })}
              </ul>
              {note.topMover && (
                <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-muted/40 p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary">{t('topMoverLabel')}</Badge>
                      <Badge variant="outline" className="tabular-nums font-normal">
                        {signedMoney(note.topMover.spendDelta, money)}
                      </Badge>
                    </div>
                    <p className="text-sm leading-relaxed text-foreground break-words">
                      {weeklyTopMoverLine(root, f, note.currency, note.topMover)}
                    </p>
                  </div>
                  {slug && (
                    <Link
                      to="/$slug/ads"
                      params={{ slug }}
                      search={{ account: note.topMover.adAccountId, range: 'last3Months' }}
                      hash="ads-account-panel"
                      className={cn(
                        buttonVariants({ variant: 'outline', size: 'sm' }),
                        'min-h-11 w-full shrink-0 justify-center sm:w-auto',
                      )}
                      data-testid="ads-weekly-top-mover-jump"
                    >
                      {t('viewAccount')}
                    </Link>
                  )}
                </div>
              )}
              {skipped && <p className="text-xs text-muted-foreground break-words">{skipped}</p>}
            </Card>
          );
        })}
      </div>
    </section>
  );
}
