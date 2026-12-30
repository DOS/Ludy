// SPDX-License-Identifier: AGPL-3.0-only
// The spend flags of the Ads screen (issue #2378, upgraded #13894): scannable alert cards for owners and admins
// showing where the month's spend is heading against a cap, a day that spent far more than its share of a cap, and a
// campaign whose cost per result jumped, each with direct >= 44px jump links to the matching account or cap settings.
// Worked out from the stored figures with fixed rules and no model; a flag changes nothing.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { AdAccountView, AdsFlag } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { todayIn, type AdsSearch } from '../lib/ads.ts';
import { flagKey, flagText } from '../lib/ads-flags.ts';
import { flagSeverity, flagTargetSearch } from '../lib/ads-overview.ts';
import { orpc } from '../lib/api.ts';
import { CardSkeleton } from './ui.tsx';

function flagActionLabelKey(flag: AdsFlag): 'openAccount' | 'openDailySpend' | 'reviewCaps' {
  if (flag.kind === 'cpr') return 'openAccount';
  if (!flag.adAccountId) return 'reviewCaps';
  return flag.kind === 'day' ? 'openDailySpend' : 'openAccount';
}

export function AdsFlagsCard({
  slug,
  accounts,
  currentSearch,
  now,
}: {
  slug?: string | undefined;
  accounts?: readonly Pick<AdAccountView, 'id' | 'timeZone'>[] | undefined;
  currentSearch?: Pick<AdsSearch, 'account' | 'range'> | undefined;
  now?: Date | undefined;
}) {
  const t = useTranslations('ads.flags');
  const root = useTranslations();
  const f = useFormat();
  const flags = useQuery(orpc.ads.flags.queryOptions());
  if (flags.isPending) return <CardSkeleton />;
  if (flags.isError) {
    return (
      <div className="flex flex-wrap items-center gap-3" role="status">
        <p className="text-sm text-muted-foreground">{t('error')}</p>
        <Button type="button" variant="outline" size="sm" loading={flags.isRefetching} onClick={() => void flags.refetch()}>
          {t('retry')}
        </Button>
      </div>
    );
  }
  const list = flags.data;
  if (list.length === 0) return null;
  const clock = now ?? new Date();
  const zoneByAccount = new Map((accounts ?? []).map((a) => [a.id, a.timeZone] as const));
  return (
    <section aria-labelledby="ads-flags-title" className="min-w-0 space-y-3" data-testid="ads-flags-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="ads-flags-title" className="text-base font-semibold text-foreground">
            {t('title')}
          </h2>
          <Badge variant="warning" className="tabular-nums">
            {t('countLabel', { count: list.length })}
          </Badge>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">{t('hint')}</p>
      <ul className="grid gap-3 md:grid-cols-2" role="list">
        {list.map((flag) => {
          const severity = flagSeverity(flag);
          const timeZone = flag.adAccountId ? (zoneByAccount.get(flag.adAccountId) ?? null) : null;
          const accountMonth = todayIn(timeZone, clock).slice(0, 7);
          const search = flagTargetSearch(flag, accountMonth, currentSearch);
          const targetName =
            flag.kind === 'cpr' ? flag.accountName : flag.scope === 'org' ? t('scopeOrg') : (flag.accountName ?? t('scopeAccount'));
          return (
            <li key={flagKey(flag)} className="min-w-0">
              <Card
                className={cn(
                  'flex h-full min-w-0 flex-col justify-between gap-3 border-l-4 p-4',
                  severity === 'destructive' ? 'border-l-destructive' : 'border-l-warning',
                )}
                data-testid={`ads-flag-item-${flag.kind}`}
              >
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={severity === 'destructive' ? 'destructive' : 'warning'}>
                      {t(`kinds.${flag.kind}`)}
                    </Badge>
                    <Badge variant="outline" className="font-normal">
                      {flag.currency}
                    </Badge>
                    {'ratio' in flag && (
                      <Badge variant="secondary" className="tabular-nums font-medium">
                        {t('ratioValue', { ratio: f.decimal(flag.ratio, 2) })}
                      </Badge>
                    )}
                    <span className="max-w-full truncate text-xs text-subtle-foreground">{targetName}</span>
                  </div>
                  <p className="text-sm leading-relaxed text-foreground break-words">{flagText(root, f, flag)}</p>
                </div>
                {slug && (
                  <div className="pt-1">
                    <Link
                      to="/$slug/ads"
                      params={{ slug }}
                      search={search}
                      {...(search.account && !search.settings ? { hash: 'ads-account-panel' } : {})}
                      className={cn(
                        buttonVariants({ variant: 'outline', size: 'sm' }),
                        'min-h-11 w-full justify-center sm:w-auto',
                      )}
                      data-testid={`ads-flag-jump-${flag.kind}`}
                    >
                      {t(flagActionLabelKey(flag))}
                    </Link>
                  </div>
                )}
              </Card>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
