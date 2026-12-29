// SPDX-License-Identifier: AGPL-3.0-only
// The Inbox card of a request to open the way to spend (ADR-0043 point 1, issue #2294): what changes if it is approved, in one
// sentence of the reader's language, built from the change the server read from the proposal (ads.proposal.change). It posts
// nothing to the books, so there is no entry and no checks to show; a request the server cannot read shows its title alone.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Card } from '@ludy/ui/components/card';
import { useFormat } from '../i18n/provider.tsx';
import { adsChangeText, isAdsManageChange } from '../lib/ads-change.ts';
import { orpc } from '../lib/api.ts';
import { AdsPlanPreview, useAdsPlanView } from './ads-plan-preview.tsx';
import { CardSkeleton } from './ui.tsx';

export function AdsProposalCard({ id, title, slug }: { id: string; title: string; slug: string }) {
  const t = useTranslations('inboxDetail');
  const root = useTranslations();
  const f = useFormat();
  const view = useQuery(orpc.ads.proposal.queryOptions({ input: { id } }));
  const change = view.data?.change ?? null;
  const plan = useAdsPlanView(change);
  // A resume, a budget raise or a longer schedule of a running ad (W4, #3835): what the approver signs is the largest amount the launch can spend with the change.
  const manage = change && isAdsManageChange(change) ? change : null;
  // The server says when this deployment has no launch writer: the card then never promises a launch (#3675).
  const noLauncher = change?.change === 'campaign_launch' && view.data?.canLaunch === false;
  const text = change ? adsChangeText(change, root, (amount, currency) => f.money(amount, currency), (day) => f.date(day), view.data?.canLaunch ?? null) : null;
  return (
    <Card className="block space-y-3 p-4" data-testid="ads-change">
      <p className="text-sm font-medium text-muted-foreground">{t('adsChange')}</p>
      {view.isLoading ? (
        <CardSkeleton />
      ) : text ? (
        <div className="space-y-3">
          {plan && (
            // What the approver signs comes first and is the loudest line: the most the plan can spend.
            <div data-testid="ads-plan-amount">
              <p className="text-sm text-muted-foreground">{root('ads.change.plan.maxSpend')}</p>
              <p className="text-2xl font-bold text-foreground">{plan.amount}</p>
              <p className="text-sm text-muted-foreground">{plan.spend}</p>
            </div>
          )}
          {manage && (
            <div data-testid="ads-manage-amount">
              <p className="text-sm text-muted-foreground">{root('ads.change.plan.maxSpend')}</p>
              <p className="text-2xl font-bold text-foreground">{f.money(manage.amount, manage.currency)}</p>
              <p className="text-sm text-muted-foreground">{t('adsManageWas', { amount: f.money(manage.previousAmount, manage.currency) })}</p>
            </div>
          )}
          {change?.change === 'autopilot_policy' && (
            <div className="space-y-3" data-testid="ads-autopilot-cap">
              <div>
                <p className="text-sm text-muted-foreground">
                  {change.autoPauseEnabled
                    ? root('ads.autopilot.monthlyCapLabel')
                    : root('ads.autopilot.monthlyRebalanceCapLabel')}
                </p>
                <p className="text-2xl font-bold text-foreground">{f.money(change.monthlyCap, change.currency)}</p>
                <p className="text-sm text-muted-foreground">
                  {change.autoPauseEnabled
                    ? root('ads.autopilot.weeklyCapInline', { amount: f.money(change.weeklyCap, change.currency) })
                    : root('ads.autopilot.weeklyRebalanceCapInline', { amount: f.money(change.weeklyCap, change.currency) })}
                </p>
              </div>
              <p
                role="note"
                data-testid={change.autoPauseEnabled ? 'ads-autopilot-cap-disclosure' : 'ads-autopilot-no-autopause-note'}
                className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs leading-relaxed text-foreground"
              >
                {change.autoPauseEnabled
                  ? root('ads.autopilot.autoPauseCapDisclaimer')
                  : root('ads.autopilot.noAutoPauseCapNote')}
              </p>
              <dl className="grid gap-2 rounded-md border border-border bg-muted/30 p-3 text-xs sm:grid-cols-2">
                <div>
                  <dt className="text-muted-foreground">{root('ads.autopilot.maxZeroResultLabel')}</dt>
                  <dd className="font-medium text-foreground">{f.money(change.maxZeroResultSpend, change.currency)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{root('ads.autopilot.targetCpaLabel')}</dt>
                  <dd className="font-medium text-foreground">
                    {change.targetCpa !== null ? f.money(change.targetCpa, change.currency) : root('ads.autopilot.noneValue')}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{root('ads.autopilot.autoPauseLabel')}</dt>
                  <dd className="font-medium text-foreground">
                    {change.autoPauseEnabled ? root('ads.autopilot.enabledValue') : root('ads.autopilot.disabledValue')}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{root('ads.autopilot.autoRebalanceLabel')}</dt>
                  <dd className="font-medium text-foreground">
                    {change.autoRebalanceEnabled
                      ? `${root('ads.autopilot.enabledValue')} (${change.maxShiftPct}%)`
                      : root('ads.autopilot.disabledValue')}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{root('ads.autopilot.resultKindLabel')}</dt>
                  <dd className="font-medium text-foreground">{change.resultKind}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{root('ads.autopilot.expiresAtLabel')}</dt>
                  <dd className="font-medium text-foreground">
                    {change.expiresAt !== null ? f.date(change.expiresAt.slice(0, 10)) : root('ads.autopilot.indefiniteValue')}
                  </dd>
                </div>
              </dl>
            </div>
          )}
          <div className="space-y-1">
            <p className="break-words text-base font-semibold text-foreground">{text.title}</p>
            <p className="text-sm text-muted-foreground">
              {change?.change === 'autopilot_policy' && change.autoPauseEnabled
                ? root('ads.change.autopilotPolicyDetail', {
                    weeklyCap: f.money(change.weeklyCap, change.currency),
                    monthlyCap: f.money(change.monthlyCap, change.currency),
                    maxZeroResultSpend: f.money(change.maxZeroResultSpend, change.currency),
                    maxShiftPct: change.maxShiftPct,
                  })
                : text.detail}
            </p>
          </div>
          {noLauncher && (
            <p role="note" data-testid="ads-no-launcher" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm font-medium text-foreground">
              {t('adsNoLauncher')}
            </p>
          )}
          {plan && <AdsPlanPreview plan={plan} />}
        </div>
      ) : (
        <p className="text-sm text-foreground">{title}</p>
      )}
      <Link
        to="/$slug/ads"
        params={{ slug }}
        className="inline-flex w-fit max-md:min-h-11 pointer-coarse:min-h-11 items-center rounded-sm text-sm text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      >
        {t('adsOpenScreen')}
      </Link>
    </Card>
  );
}
