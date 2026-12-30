// SPDX-License-Identifier: AGPL-3.0-only
// The Ads screen (ADR-0040, issue #2217, plan docs/plan/ads.md sections 2, 3, 6 and 7.3), a group of the Social app on the
// rail, with the ads module. It reads what the org's ad platforms report: per ad account the spend, impressions, clicks and
// results of each day, by month and by campaign, and the cost per result worked out from the action the owner chose to
// count as a result. Read only: nothing here creates, edits or pauses a campaign, and no figure is converted from the
// account's own currency. Owners and admins connect (the offline sandbox platform, and Meta through its sign-in dialog,
// #2218) and set an account up; owners,
// admins and members ask for a refresh; every role reads. Each account says whether it can only read or can also run ads (a
// second connection the owner makes while the org's switch of running ads is on, components/ads-write.tsx). Next to the books, where finance runs, the platform's monthly
// spend sits beside the ledger's advertising expense (components/ads-books-strip.tsx). The server and the row policies
// decide each rule; the screen only offers what can succeed and shows the server's reason otherwise.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { type AdAccountView, type AdsSummary, type LegalEntity } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { AdsBooksStrip } from '../components/ads-books-strip.tsx';
import { AdsDailySpendChart } from '../components/ads-daily-spend-chart.tsx';
import { AdsConnectDialog, ConnectGoogle, ConnectLinkedIn, ConnectMeta, ConnectSandboxForm, ConnectTikTok, ConnectX } from '../components/ads-connect-dialog.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { AdsFlagSettingsCard } from '../components/ads-flag-settings.tsx';
import { AdsStyleProfileCard } from '../components/ads-style-profile.tsx';
import { AdsRunStatus } from '../components/ads-run-status.tsx';
import { AdsCommittedStrip } from '../components/ads-committed.tsx';
import { AdsAutopilotCard } from '../components/ads-autopilot-card.tsx';
import { AdsConversionsPanel } from '../components/ads-conversions.tsx';
import { AdsFlagsCard } from '../components/ads-flags.tsx';
import { AdsManagedSpendCard } from '../components/ads-managed-spend.tsx';
import { AdsWeeklyNoteCard } from '../components/ads-weekly-note.tsx';
import { AdsRevokeNotice, AdsWriteCard } from '../components/ads-write.tsx';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, Field, focusFirstInvalid, PageCanvas, PageHeader, TableSkeleton, useFieldErrors } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  ADS_RANGES,
  DEFAULT_ADS_RANGE,
  connectionEndsSoon,
  FIRST_SYNC_POLL_LIMIT,
  FIRST_SYNC_POLL_MS,
  REFRESH_POLL_MS,
  REFRESH_WATCH_MS,
  adReadOAuthProviders,
  adProviderName,
  adWriteOffer,
  adsRange,
  awaitsFirstSync,
  configureChanges,
  expenseCodeProblem,
  hasFigures,
  isAdOAuthProvider,
  isCalmRefusal,
  isNamedResultKind,
  isSandboxProvider,
  keyFor,
  recentlyRan,
  resultKindChoices,
  syncHeld,
  todayIn,
  type AdsRangeKind,
  type AdsSearch,
  type AdsSettingsTab,
  type KeyHolder,
} from '../lib/ads.ts';
import { disconnectConfirmText, hasOpenWriteConnection } from '../lib/ads-write.ts';
import { computeAdsKpis } from '../lib/ads-overview.ts';
import { getConfig } from '../lib/auth.ts';
import { monthLabel } from '../lib/period-lock.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';

export { ConnectGoogle, ConnectLinkedIn, ConnectMeta, ConnectSandboxForm, ConnectTikTok, ConnectX };

// The id of the result kind select, so the prompt in the totals can send the focus to it.
const RESULT_KIND_FIELD = 'ads-result-kind';

const refreshAccounts = () => queryClient.invalidateQueries({ queryKey: orpc.ads.accounts.key() });
// The spend flags and 7-day comparison note are worked out from the same figures and caps, so they follow them.
const refreshFigures = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.ads.summary.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.managedSpend.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.syncRuns.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.flags.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.weeklyNote.key() }),
  ]);

// The name of a result kind: our own words for the kinds the sandbox offers, the platform's key for any other.
function useKindName(): (kind: string) => string {
  const t = useTranslations('ads');
  return (kind) => (isNamedResultKind(kind) ? t(`resultKinds.${kind}`) : kind);
}

const H2 = 'text-base font-semibold text-foreground';

// ---------------------------------------------------------------------------------------------------------------------
// Empty state: single primary CTA opening AdsConnectDialog (#7073)

export function AdsEmpty({
  canManage,
  sandbox,
  meta,
  google,
  tiktok,
  linkedin,
  x,
  entities,
  onConnected,
}: {
  canManage: boolean;
  sandbox: boolean;
  meta?: { slug: string } | undefined;
  google?: { slug: string } | undefined;
  tiktok?: { slug: string } | undefined;
  linkedin?: { slug: string } | undefined;
  x?: { slug: string } | undefined;
  entities: readonly LegalEntity[];
  onConnected: (adAccountId: string) => void;
}) {
  const t = useTranslations('ads');
  const [dialogOpen, setDialogOpen] = useState(false);
  const hasPlatform = sandbox || Boolean(meta) || Boolean(google) || Boolean(tiktok) || Boolean(linkedin) || Boolean(x);
  return (
    <div className="space-y-6">
      <Empty
        title={t('emptyTitle')}
        hint={t('emptyHint')}
        action={
          canManage && hasPlatform ? (
            <Button type="button" size="lg" className={TOUCH_BUTTON} data-testid="ads-connect-button" onClick={() => setDialogOpen(true)}>
              {t('connectDialog.openButton')}
            </Button>
          ) : undefined
        }
      />
      {!hasPlatform ? (
        // Only an owner or an admin can do anything about a deployment with no ad platform; a member is told nothing they cannot act on.
        canManage && (
          <p className="text-sm text-muted-foreground" role="status">
            {t('noPlatform')}
          </p>
        )
      ) : !canManage ? (
        <p className="text-sm text-muted-foreground">{t('emptyMembers')}</p>
      ) : (
        <AdsConnectDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          sandbox={sandbox}
          meta={meta}
          google={google}
          tiktok={tiktok}
          linkedin={linkedin}
          x={x}
          entities={entities}
          onConnected={onConnected}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The account: its header, how its last update went, and a way to ask for another

// How the last update of the account went: when the figures run to, what failed and why in plain words, and when the next
// try is. Everything comes from the account's own row; the history of runs is below. An account whose connection is not
// active (expired, disconnected, in trouble) claims nothing live: its figures are "stored", it will not retry, and a
// line says why and who can fix it. A disconnect the owner chose is said quietly; the other two are a warning.
function SyncStatus({ account }: { account: AdAccountView }) {
  const t = useTranslations('ads');
  const f = useFormat();
  const nowMs = useNowUntil(0);
  const active = account.connectionStatus === 'active';
  const capabilityText = account.canRunAds
    ? t('canRunAds')
    : account.extraScopes.length > 0
      ? t('extraScopes', { count: account.extraScopes.length })
      : account.provider === 'google_ads'
        ? t('googleReadOnly')
        : t('readOnly');
  const capabilityBadge = account.canRunAds
    ? t('canRunAds').split(':')[0]
    : account.extraScopes.length > 0
      ? t('extraScopes', { count: account.extraScopes.length }).split('.')[0]
      : account.provider === 'google_ads'
        ? t('googleReadOnly').split(':')[0]
        : t('readOnly').split(':')[0];
  const hasDetail = Boolean(
    capabilityText || account.lastRunAt || (active && account.nextRunAt) || (active && account.lastErrorKind && account.currency !== null),
  );
  return (
    <div className="mt-3 space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {account.syncedThrough && (
          <Badge variant="outline" className="font-normal tabular-nums">
            {active ? t('syncedThrough', { day: f.date(account.syncedThrough) }) : t('storedThrough', { day: f.date(account.syncedThrough) })}
          </Badge>
        )}
        <Badge
          variant={account.canRunAds ? 'success' : account.extraScopes.length > 0 ? 'warning' : 'secondary'}
          role={account.canRunAds || account.extraScopes.length > 0 ? 'status' : undefined}
          className="h-auto max-w-full shrink whitespace-normal py-0.5 text-left"
        >
          {capabilityBadge}
        </Badge>
        {hasDetail && (
          <InfoPopover label={account.name} title={account.name}>
            <div className="space-y-1.5 text-xs leading-relaxed">
              <p>{capabilityText}</p>
              {account.lastRunAt && <p className="tabular-nums">{t('lastRun', { when: f.dateTime(account.lastRunAt) })}</p>}
              {active && account.nextRunAt && <p className="tabular-nums">{t('nextRun', { when: f.dateTime(account.nextRunAt) })}</p>}
              {active && account.lastErrorKind && account.currency !== null && <p>{t('errors.keptFigures')}</p>}
            </div>
          </InfoPopover>
        )}
      </div>
      {active && account.provider === 'google_ads' && account.connectionExpiresAt && (
        <p className="text-xs text-warning" role="status">
          {t('connectionExpiresSoon', { when: f.date(account.connectionExpiresAt) })}
        </p>
      )}
      {connectionEndsSoon(account, nowMs) && account.connectionExpiresAt && (
        <p className="text-xs text-warning" role="status">
          {t('connectionEndsSoon', { when: f.date(account.connectionExpiresAt) })}
        </p>
      )}
      {account.connectionStatus !== 'active' && (
        <p className={account.connectionStatus === 'revoked' ? 'text-xs text-muted-foreground' : 'text-xs text-warning'} role="status">
          {account.pausedReason && account.pausedReason !== 'disconnected' && account.pausedSince
            ? t(`paused.${account.pausedReason}`, { since: f.date(account.pausedSince), provider: adProviderName(account.provider) })
            : t(`connectionHint.${account.connectionStatus}`)}
        </p>
      )}
      {active && account.lastErrorKind && (
        <p className="text-xs text-warning" role="status">
          {t(`errors.${account.lastErrorKind}`)}
        </p>
      )}
    </div>
  );
}

// The time now, read again when `until` (a time in ms, 0 for none) has passed, so what depends on a hold ending changes
// by itself.
function useNowUntil(until: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const wait = until - Date.now();
    if (wait <= 0) return undefined;
    // A timer holds at most about 24 days; a hold is minutes.
    const timer = setTimeout(() => setNow(Date.now()), Math.min(wait + 100, 2_000_000_000));
    return () => clearTimeout(timer);
  }, [until]);
  return now;
}

export function AccountHeader({ account, canRefresh, onRequested }: { account: AdAccountView; canRefresh: boolean; onRequested: () => void }) {
  const t = useTranslations('ads');
  const f = useFormat();
  const headingId = useId();
  const holdId = useId();
  const refresh = useMutation(
    orpc.ads.requestSync.mutationOptions({
      onSuccess: async () => {
        toast(t('refreshToast'));
        onRequested();
        await refreshAccounts();
      },
    }),
  );
  // Asking twice within a minute, or while the platform holds the account back, is not a fault: the server says so, and
  // the screen says it calmly.
  const calm = isCalmRefusal(refresh.error);
  const active = account.connectionStatus === 'active';
  // While the platform holds the account back (a rate limit, until its next try) the server refuses a refresh, so the
  // button waits with it and the time is shown beside it.
  const now = useNowUntil(account.nextRunAt === null ? 0 : Date.parse(account.nextRunAt));
  const held = active && syncHeld(account, now);
  return (
    <section aria-labelledby={headingId}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={headingId} className="text-lg font-semibold break-words text-foreground">
            {account.name}
          </h2>
          <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-subtle-foreground">
            {isSandboxProvider(account.provider) && <Badge variant="outline">{t('sandboxBadge')}</Badge>}
            {isAdOAuthProvider(account.provider) && <Badge variant="outline">{adProviderName(account.provider)}</Badge>}
            {account.connectionStatus !== 'active' && (
              // A disconnect the owner chose is a quiet state; an expired connection or one in trouble is a warning.
              <Badge variant={account.connectionStatus === 'revoked' ? 'secondary' : 'warning'}>{t(`connection.${account.connectionStatus}`)}</Badge>
            )}
            {account.currency !== null && account.timeZone !== null && <span>{t('currencyAndZone', { currency: account.currency, zone: account.timeZone === 'Asia/Ho_Chi_Minh' ? t('zoneVietnam') : t('zoneNamed', { zone: account.timeZone }) })}</span>}
          </p>
        </div>
        {canRefresh && (
          <div className="flex flex-col items-start gap-1 sm:items-end">
            <Button
              loading={refresh.isPending}
              variant="outline"
              size="lg"
              className={TOUCH_BUTTON}
              disabled={!active || held}
              aria-describedby={held ? holdId : undefined}
              onClick={() => refresh.mutate({ adAccountId: account.id, idempotencyKey: crypto.randomUUID() })}
            >
              {t('refresh')}
            </Button>
            {held && account.nextRunAt && (
              <p id={holdId} className="text-xs text-subtle-foreground">
                {t('refreshHold', { when: f.dateTime(account.nextRunAt) })}
              </p>
            )}
          </div>
        )}
      </div>
      <SyncStatus account={account} />
      {refresh.error &&
        (calm ? (
          <p className="mt-2 text-sm text-muted-foreground" role="status">
            {errorMessage(refresh.error)}
          </p>
        ) : (
          <ErrorText>{errorMessage(refresh.error)}</ErrorText>
        ))}
    </section>
  );
}

// The account's last updates (ads.syncRuns), read only when the list is opened.
function SyncRuns({ account }: { account: AdAccountView }) {
  const t = useTranslations('ads');
  const f = useFormat();
  const [open, setOpen] = useState(false);
  const runs = useQuery({ ...orpc.ads.syncRuns.queryOptions({ input: { adAccountId: account.id } }), enabled: open });
  return (
    <DisclosureCard title={t('runs.title')} open={open} onOpenChange={setOpen}>
      {runs.error ? (
        <ErrorText>{errorMessage(runs.error)}</ErrorText>
      ) : !runs.data ? (
        <TableSkeleton columns={3} rows={3} />
      ) : runs.data.length === 0 ? (
        <p className="text-muted-foreground">{t('runs.empty')}</p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {runs.data.slice(0, 10).map((run) => (
            <li key={run.id} className="space-y-1 px-3 py-2">
              <p className="flex flex-wrap items-center gap-2">
                <span className="text-foreground">{f.dateTime(run.startedAt)}</span>
                <Badge variant={run.status === 'ok' ? 'success' : 'warning'}>{t(`runs.${run.status}`)}</Badge>
                {run.windowFrom && run.windowTo && <span className="text-xs text-subtle-foreground">{t('runs.window', { from: f.date(run.windowFrom), to: f.date(run.windowTo) })}</span>}
                <span className="text-xs text-subtle-foreground tabular-nums">{t('runs.rows', { count: run.rowsWritten })}</span>
              </p>
              {run.errorKind && <p className="text-xs text-muted-foreground">{t(`errors.${run.errorKind}`)}</p>}
            </li>
          ))}
        </ul>
      )}
    </DisclosureCard>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The figures

function RangeControl({ value, range, onChange }: { value: AdsRangeKind; range: { from: string; to: string }; onChange: (kind: AdsRangeKind) => void }) {
  const t = useTranslations('ads');
  const f = useFormat();
  return (
    <div className="flex flex-wrap items-end gap-3">
      <Field label={t('periodLabel')} className="w-56">
        {(control) => (
          <NativeSelect {...control} className="w-full" value={value} onChange={(e) => onChange(e.target.value as AdsRangeKind)}>
            {ADS_RANGES.map((kind) => (
              <NativeSelectOption key={kind} value={kind}>
                {t(`ranges.${kind}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
      <p className="pb-1.5 text-xs text-subtle-foreground">{t('rangeDays', { from: f.date(range.from), to: f.date(range.to) })}</p>
    </div>
  );
}

function Stat({ label, note, children }: { label: string; note?: string | undefined; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-subtle-foreground">{label}</dt>
      <dd className="mt-1 text-lg font-semibold tracking-tight text-foreground tabular-nums [overflow-wrap:anywhere]">{children}</dd>
      {note && <dd className="mt-0.5 text-xs text-subtle-foreground">{note}</dd>}
    </div>
  );
}

// The period's totals. With no result kind chosen there is nothing to call a result, so the two figures that depend on it
// give way to a prompt: owners and admins are taken to the setting, the others are told who chooses.
// `onChooseResult`: where the prompt takes an owner (the Ads settings, where the result kind is set); without it the field on this screen is focused.
// `period` names the figures' own period in the heading (#3641): the range, its dates and the currency, so no figure stands without them.
export function Totals({
  summary,
  currency,
  canManage,
  onChooseResult,
  period,
  attributedRevenue,
  slug,
  crmOn = false,
}: {
  summary: AdsSummary;
  currency: string;
  canManage: boolean;
  onChooseResult?: () => void;
  period?: { kind: AdsRangeKind; from: string; to: string };
  attributedRevenue?: string | null | undefined;
  slug?: string | undefined;
  crmOn?: boolean | undefined;
}) {
  const t = useTranslations('ads');
  const f = useFormat();
  const kindName = useKindName();
  const headingId = useId();
  const { total } = summary;
  const kpis = computeAdsKpis(total, currency, attributedRevenue);
  const hasRevenue = attributedRevenue !== null && attributedRevenue !== undefined && attributedRevenue.trim() !== '';
  const roasHint =
    kpis.roas !== null ? (
      t('totals.roasHint')
    ) : hasRevenue ? (
      t('totals.roasNoSpend')
    ) : slug && crmOn ? (
      <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        <span>{t('totals.roasNoRevenue')}</span>
        <Link
          to="/$slug/reports"
          params={{ slug }}
          search={{ area: 'attribution' }}
          className="inline-flex items-center font-medium text-foreground underline underline-offset-2 max-md:min-h-11"
          data-testid="ads-roas-attribution-link"
        >
          {t('totals.openAttribution')}
        </Link>
      </span>
    ) : (
      t('totals.roasNoRevenue')
    );
  return (
    <section aria-labelledby={headingId} className="min-w-0 space-y-3">
      <h2 id={headingId} className={H2}>
        {period ? t('totalsTitleFor', { range: t(`ranges.${period.kind}`), from: f.date(period.from), to: f.date(period.to), currency }) : t('totalsTitle')}
      </h2>
      <Card className="block p-4">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-3 lg:grid-cols-5">
          <Stat label={t('totals.spend')}>{f.money(total.spend, currency)}</Stat>
          <Stat label={t('totals.impressions')}>{f.number(total.impressions)}</Stat>
          <Stat label={t('totals.clicks')}>{f.number(total.clicks)}</Stat>
          {summary.resultKind === null ? (
            <div className="col-span-2 min-w-0 space-y-2 sm:col-span-3 lg:col-span-2">
              <dt className="text-xs text-subtle-foreground">{t('totals.results')}</dt>
              <dd className="space-y-2 text-sm text-muted-foreground">
                <span className="block">{canManage ? t('chooseResultKind') : t('chooseResultKindOther')}</span>
                {canManage && (
                  <Button type="button" variant="outline" size="lg" onClick={() => (onChooseResult ? onChooseResult() : document.getElementById(RESULT_KIND_FIELD)?.focus())}>
                    {t('chooseResultKindAction')}
                  </Button>
                )}
              </dd>
            </div>
          ) : (
            <>
              <Stat label={t('totals.results')} note={kindName(summary.resultKind)}>
                {total.results === null ? '-' : f.number(total.results)}
              </Stat>
              <Stat label={t('totals.costPerResult')} note={total.costPerResult === null ? t('noResultsYet') : undefined}>
                {total.costPerResult === null ? '-' : f.money(total.costPerResult, currency)}
              </Stat>
            </>
          )}
        </dl>
      </Card>
      <StatStrip columns={3} className="grid-cols-1 gap-3 sm:grid-cols-3" data-testid="ads-efficiency-kpis">
        <StatCard
          density="compact"
          className="min-w-0 [overflow-wrap:anywhere]"
          label={t('totals.ctr')}
          value={kpis.ctrPercent === null ? t('totals.notAvailable') : `${f.decimal(kpis.ctrPercent, 2)}%`}
          hint={kpis.ctrPercent === null ? t('totals.noImpressionsYet') : t('totals.ctrHint')}
        />
        <StatCard
          density="compact"
          className="min-w-0 [overflow-wrap:anywhere]"
          label={t('totals.cpc')}
          value={kpis.cpc === null ? t('totals.notAvailable') : f.money(kpis.cpc, currency)}
          hint={kpis.cpc === null ? t('totals.noClicksYet') : t('totals.cpcHint')}
        />
        <StatCard
          density="compact"
          className="min-w-0 [overflow-wrap:anywhere]"
          label={t('totals.roas')}
          value={kpis.roas === null ? t('totals.notAvailable') : `${f.decimal(kpis.roas, 2)}x`}
          hint={roasHint}
        />
      </StatStrip>
      <p className="text-xs text-subtle-foreground">{t('howToRead')}</p>
    </section>
  );
}

// The cells of one row of a table of metrics: its first column, then spend and, where a result kind is chosen, the results
// with their cost, then impressions and clicks. The figures that matter come first, so on a phone, where the table scrolls
// sideways, they are not the right-most columns (AD-12, #3659).
function MetricRow({ cells, metric, currency, withResults }: { cells: ReactNode; metric: AdsSummary['total']; currency: string; withResults: boolean }) {
  const f = useFormat();
  return (
    <>
      <TableCell className="text-foreground">{cells}</TableCell>
      <TableCell className="text-right text-foreground tabular-nums">{f.money(metric.spend, currency)}</TableCell>
      {withResults && <TableCell className="text-right text-foreground tabular-nums">{metric.results === null ? '-' : f.number(metric.results)}</TableCell>}
      {withResults && <TableCell className="text-right text-foreground tabular-nums">{metric.costPerResult === null ? '-' : f.money(metric.costPerResult, currency)}</TableCell>}
      <TableCell className="text-right text-muted-foreground tabular-nums">{f.number(metric.impressions)}</TableCell>
      <TableCell className="text-right text-muted-foreground tabular-nums">{f.number(metric.clicks)}</TableCell>
    </>
  );
}

export type BreakdownTab = 'campaigns' | 'days' | 'months' | 'books';

export function Breakdowns({
  summary,
  currency,
  booksSlot,
  defaultTab = 'campaigns',
}: {
  summary: AdsSummary;
  currency: string;
  booksSlot?: ReactNode | undefined;
  defaultTab?: BreakdownTab | undefined;
}) {
  const t = useTranslations('ads');
  const f = useFormat();
  const monthsId = useId();
  const campaignsId = useId();
  const daysId = useId();
  const withResults = summary.resultKind !== null;
  const results = withResults ? [t('columns.results'), t('columns.costPerResult')] : [];
  // After the name every column is a right-aligned number.
  const numeric = withResults ? [1, 2, 3, 4, 5] : [1, 2, 3];
  return (
    <Tabs defaultValue={defaultTab} className="space-y-4" data-testid="ads-breakdowns-tabs">
      <div className="scroll-fade-x overflow-x-auto [scroll-padding-inline:0.75rem]">
        <TabsList className="inline-flex h-auto min-w-max flex-nowrap justify-start gap-1">
          <TabsTrigger value="campaigns" className="flex-none px-3 py-1.5 max-md:min-h-11">
            {t('campaignsTitle')}
          </TabsTrigger>
          <TabsTrigger value="days" className="flex-none px-3 py-1.5 max-md:min-h-11">
            {t('daysTitle')}
          </TabsTrigger>
          <TabsTrigger value="months" className="flex-none px-3 py-1.5 max-md:min-h-11">
            {t('monthsTitle')}
          </TabsTrigger>
          {booksSlot && (
            <TabsTrigger value="books" className="flex-none px-3 py-1.5 max-md:min-h-11">
              {t('books.tabTitle')}
            </TabsTrigger>
          )}
        </TabsList>
      </div>

      <TabsContent value="campaigns">
        <section aria-labelledby={campaignsId} className="space-y-3">
          <h2 id={campaignsId} className="sr-only">
            {t('campaignsTitle')}
          </h2>
          {summary.campaigns.length === 0 ? (
            <Empty compact title={t('campaignsEmpty')} />
          ) : (
            <DataTable head={[t('columns.campaign'), t('columns.spend'), ...results, t('columns.impressions'), t('columns.clicks')]} numeric={numeric}>
              {summary.campaigns.map((c) => (
                <TableRow key={c.externalObjectId}>
                  <MetricRow cells={c.name || c.externalObjectId} metric={c} currency={currency} withResults={withResults} />
                </TableRow>
              ))}
            </DataTable>
          )}
        </section>
      </TabsContent>

      <TabsContent value="days">
        <section aria-labelledby={daysId} className="space-y-3">
          <h2 id={daysId} className="sr-only">
            {t('daysTitle')}
          </h2>
          <DataTable
            head={[t('columns.day'), t('columns.spend'), ...results, t('columns.impressions'), t('columns.clicks'), t('columns.reach')]}
            numeric={[1, 2, 3, 4, ...(withResults ? [5, 6] : [])]}
          >
            {summary.days.toReversed().map((d) => (
              <TableRow key={d.day}>
                <TableCell className="text-foreground tabular-nums">
                  {f.date(d.day)}
                  {!d.settled && <span className="ml-2 text-xs text-subtle-foreground">{t('notFinal')}</span>}
                </TableCell>
                <TableCell className="text-right text-foreground tabular-nums">{f.money(d.spend, currency)}</TableCell>
                {withResults && <TableCell className="text-right text-foreground tabular-nums">{d.results === null ? '-' : f.number(d.results)}</TableCell>}
                {withResults && <TableCell className="text-right text-foreground tabular-nums">{d.costPerResult === null ? '-' : f.money(d.costPerResult, currency)}</TableCell>}
                <TableCell className="text-right text-muted-foreground tabular-nums">{f.number(d.impressions)}</TableCell>
                <TableCell className="text-right text-muted-foreground tabular-nums">{f.number(d.clicks)}</TableCell>
                <TableCell className="text-right text-muted-foreground tabular-nums">{d.reach === null ? '-' : f.number(d.reach)}</TableCell>
              </TableRow>
            ))}
          </DataTable>
          <div className="flex items-center justify-end">
            <InfoPopover label={`${t('notFinal')} / ${t('columns.reach')}`} title={t('daysTitle')}>
              <div className="space-y-2 text-xs leading-relaxed">
                <p>{t('notFinalHint')}</p>
                <p>{t('reachHint')}</p>
              </div>
            </InfoPopover>
          </div>
        </section>
      </TabsContent>

      <TabsContent value="months">
        <section aria-labelledby={monthsId} className="space-y-3">
          <h2 id={monthsId} className="sr-only">
            {t('monthsTitle')}
          </h2>
          <DataTable head={[t('columns.month'), t('columns.spend'), ...results, t('columns.impressions'), t('columns.clicks')]} numeric={numeric}>
            {summary.months.toReversed().map((m) => (
              <TableRow key={m.month}>
                <MetricRow cells={monthLabel(m.month)} metric={m} currency={currency} withResults={withResults} />
              </TableRow>
            ))}
          </DataTable>
        </section>
      </TabsContent>

      {booksSlot && <TabsContent value="books">{booksSlot}</TabsContent>}
    </Tabs>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Settings (owners and admins)

// Disconnecting the account (ads.disconnectAccount, owners and admins), asked first in a dialog: Ads is the only place to do it,
// since the channels screen does not list ad accounts. It closes the connection that reads the account and the one that can run
// ads, if it has one, and drops both sealed tokens; the dialog says so, with what the platform still holds. The stored figures
// stay and the account stays in the picker as "disconnected", read only; nothing is shown for one that already is, unless a
// connection that can run ads is still open on it.
function DisconnectAction({ account }: { account: AdAccountView }) {
  const t = useTranslations('ads');
  const root = useTranslations();
  const attempt = useRef<KeyHolder | null>(null);
  const disconnect = useMutation(
    orpc.ads.disconnectAccount.mutationOptions({
      onSuccess: async () => {
        attempt.current = null;
        toast(t('settings.disconnected'));
        await Promise.all([refreshAccounts(), refreshFigures()]);
      },
    }),
  );
  if (account.connectionStatus === 'revoked' && !hasOpenWriteConnection(account)) return null;
  return (
    <div className="space-y-2 border-t pt-4">
      <p className="text-sm text-muted-foreground">{t('settings.disconnectHint')}</p>
      <ConfirmDialog
        destructive
        title={t('settings.disconnectTitle')}
        description={disconnectConfirmText(root, account)}
        confirm={t('settings.disconnect')}
        render={<Button loading={disconnect.isPending} variant="outline" size="lg" />}
        onConfirm={() => {
          // A retry after a lost answer is the same request.
          attempt.current = keyFor(attempt.current, account.id);
          disconnect.mutate({ adAccountId: account.id, idempotencyKey: attempt.current.key });
        }}
      >
        {t('settings.disconnect')}
      </ConfirmDialog>
      {disconnect.error && <ErrorText>{errorMessage(disconnect.error)}</ErrorText>}
    </div>
  );
}

// Deleting what Ads stored for the account (ads.deleteHistory, owners and admins; owner answer Q4 of #2214: the figures stay
// after a disconnect, with this explicit action to delete them), asked first in a dialog. A connected account reads its 13
// months again at the next update; one whose connection is closed also loses its row, so nothing of it is left.
function DeleteHistoryAction({ account }: { account: AdAccountView }) {
  const t = useTranslations('ads');
  const attempt = useRef<KeyHolder | null>(null);
  const closed = account.connectionStatus === 'revoked';
  const remove = useMutation(
    orpc.ads.deleteHistory.mutationOptions({
      onSuccess: async (done) => {
        attempt.current = null;
        toast(done.removed ? t('settings.accountDeleted') : t('settings.historyDeleted', { days: String(done.days) }));
        await Promise.all([refreshAccounts(), refreshFigures()]);
      },
    }),
  );
  return (
    <div className="space-y-2 border-t pt-4">
      <p className="text-sm text-muted-foreground">{t('settings.deleteHistoryHint')}</p>
      <ConfirmDialog
        destructive
        title={t('settings.deleteHistoryTitle')}
        description={t(closed ? 'settings.deleteHistoryBodyClosed' : 'settings.deleteHistoryBody', { name: account.name })}
        confirm={t('settings.deleteHistory')}
        render={<Button loading={remove.isPending} variant="outline" size="lg" />}
        onConfirm={() => {
          // A retry after a lost answer is the same request.
          attempt.current = keyFor(attempt.current, account.id);
          remove.mutate({ adAccountId: account.id, idempotencyKey: attempt.current.key });
        }}
      >
        {t('settings.deleteHistory')}
      </ConfirmDialog>
      {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
    </div>
  );
}

// The action that counts as a result, the expense account of the books to compare with, and the legal entity whose books
// those are. Only what changed is sent. The card starts from the account as the server has it: the caller keys it by the
// account's settings, so a change made elsewhere shows here.
export function AdsSettingsCard({ account, entities }: { account: AdAccountView; entities: readonly LegalEntity[] }) {
  const t = useTranslations('ads');
  const kindName = useKindName();
  const headingId = useId();
  const several = entities.length > 1;
  const [form, setForm] = useState({
    resultKind: account.resultKind ?? '',
    expenseAccountCode: account.expenseAccountCode ?? '',
    legalEntityId: account.legalEntityId,
  });
  const fields = useFieldErrors<'expenseAccountCode'>(() => (expenseCodeProblem(form.expenseAccountCode) ? t('settings.expenseCodeFormat') : null));
  const attempt = useRef<KeyHolder | null>(null);
  const changes = configureChanges(account, form, several);
  const kinds = resultKindChoices(account.resultKinds, account.resultKind);
  const save = useMutation(
    orpc.ads.configure.mutationOptions({
      onSuccess: async () => {
        attempt.current = null;
        toast(t('settings.saved'));
        await Promise.all([refreshAccounts(), refreshFigures()]);
      },
    }),
  );
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['expenseAccountCode'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    const next = configureChanges(account, form, several);
    if (!next) return;
    attempt.current = keyFor(attempt.current, JSON.stringify(next));
    save.mutate({ adAccountId: account.id, ...next, idempotencyKey: attempt.current.key });
  };
  return (
    <Card className="block space-y-4 p-4">
      <form className="space-y-4" onSubmit={submit} aria-labelledby={headingId} noValidate>
        <h2 id={headingId} className={H2}>
          {t('settings.title')}
        </h2>
        <Field id={RESULT_KIND_FIELD} label={t('settings.resultKind')} hint={kinds.length === 0 ? t('settings.noResultKinds') : t('settings.resultKindHint')}>
          {(control) => (
            <NativeSelect {...control} className="w-full max-w-sm" value={form.resultKind} disabled={kinds.length === 0} onChange={(e) => setForm({ ...form, resultKind: e.target.value })}>
              <NativeSelectOption value="">{t('settings.noResultKind')}</NativeSelectOption>
              {kinds.map((kind) => (
                <NativeSelectOption key={kind} value={kind}>
                  {kindName(kind)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </Field>
        <Field label={t('settings.expenseCode')} hint={t('settings.expenseCodeHint')} error={fields.of('expenseAccountCode')}>
          {(control) => (
            <Input
              {...control}
              className="max-w-sm font-mono"
              maxLength={32}
              autoComplete="off"
              placeholder="6421"
              value={form.expenseAccountCode}
              onChange={(e) => {
                setForm({ ...form, expenseAccountCode: e.target.value });
                fields.edit('expenseAccountCode');
              }}
              onBlur={(e) => fields.blur('expenseAccountCode', e.target.value)}
            />
          )}
        </Field>
        {several && (
          <Field label={t('settings.legalEntity')} hint={t('settings.legalEntityHint')}>
            {(control) => (
              <NativeSelect {...control} className="w-full max-w-sm" value={form.legalEntityId} onChange={(e) => setForm({ ...form, legalEntityId: e.target.value })}>
                {entities.map((e) => (
                  <NativeSelectOption key={e.id} value={e.id}>
                    {e.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
        )}
        <Button loading={save.isPending} type="submit" size="lg" disabled={!changes}>
          {t('settings.save')}
        </Button>
        {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      </form>
      {/* Outside the form: sync history and destructive dialogs are not part of saving the settings. */}
      <div className="border-t pt-4">
        <SyncRuns account={account} />
      </div>
      <DisconnectAction account={account} />
      <DeleteHistoryAction account={account} />
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The page

// Reads the account's figures again when a run finishes (its row says so), so a refresh shows without a reload.
function useRefetchOnRun(account: AdAccountView) {
  const stamp = `${account.lastRunAt ?? ''}|${account.syncedThrough ?? ''}|${account.settledThrough ?? ''}`;
  const seen = useRef(stamp);
  useEffect(() => {
    if (seen.current === stamp) return;
    seen.current = stamp;
    void refreshFigures();
  }, [stamp]);
}

function AccountPanel({
  account,
  range,
  onRange,
  role,
  entities,
  financeOn,
  crmOn = false,
  slug,
  reconnect,
  googleReconnect,
  linkedinReconnect,
  tiktokReconnect,
  xReconnect,
  onRequested,
  section = 'figures',
  onOpenSettings,
}: {
  account: AdAccountView;
  range: AdsRangeKind;
  onRange: (kind: AdsRangeKind) => void;
  role: string | undefined;
  entities: readonly LegalEntity[];
  financeOn: boolean;
  crmOn?: boolean;
  slug: string;
  // Where a paused Meta account is connected again: the org's address, when the deployment has its Meta ads app (#2219).
  reconnect: { slug: string } | undefined;
  // Where a paused Google Ads account is connected again (#2220).
  googleReconnect?: { slug: string } | undefined;
  // Where a paused LinkedIn Ads account is connected again (#7926).
  linkedinReconnect?: { slug: string } | undefined;
  // Where a paused TikTok Ads account is connected again (#7924).
  tiktokReconnect?: { slug: string } | undefined;
  // Where a paused X Ads account is connected again (#7925).
  xReconnect?: { slug: string } | undefined;
  onRequested: () => void;
  // The figures (the working screen) or the account's own settings (the Ads settings, #3640); and how an owner gets from the first to the second.
  section?: 'figures' | 'settings';
  onOpenSettings?: () => void;
}) {
  const t = useTranslations('ads');
  const canManage = role === 'owner' || role === 'admin';
  const canRefresh = canManage || role === 'member';
  // The legal entity chosen in the shell: the bank screen a line of the books strip links to opens on it.
  const shellEntityId = useChosenEntity().legalEntityId;
  useRefetchOnRun(account);
  const ready = hasFigures(account);
  // The window moves on with the clock, an hour at a time, so a tab left open does not read yesterday's month.
  const hour = Math.floor(Date.now() / 3_600_000);
  const now = new Date(hour * 3_600_000);
  const days = adsRange(range, account.timeZone, now);
  const summary = useQuery({ ...orpc.ads.summary.queryOptions({ input: { adAccountId: account.id, from: days.from, to: days.to } }), enabled: ready });
  const currency = account.currency ?? '';
  // An active connection that ends soon (a Meta token of 60 days): owners and admins reconnect it before it does, as for a paused one.
  const endsSoon = connectionEndsSoon(account, Date.now());
  if (section === 'settings') {
    return canManage ? <AdsSettingsCard key={`${account.id}:${account.resultKind}:${account.expenseAccountCode}:${account.legalEntityId}`} account={account} entities={entities} /> : null;
  }
  return (
    <div id="ads-account-panel" className="min-w-0 scroll-mt-4 space-y-8">
      <AccountHeader account={account} canRefresh={canRefresh} onRequested={onRequested} />
      {reconnect && canManage && account.provider === 'meta_ads' && (account.connectionStatus !== 'active' || endsSoon) && account.pausedReason !== 'platform_deletion' && (
        <Card className="block p-4">
          <ConnectMeta slug={reconnect.slug} another reconnect />
        </Card>
      )}
      {googleReconnect && canManage && account.provider === 'google_ads' && account.connectionStatus !== 'active' && account.pausedReason !== 'platform_deletion' && (
        <Card className="block p-4">
          <ConnectGoogle slug={googleReconnect.slug} another reconnect />
        </Card>
      )}
      {linkedinReconnect && canManage && account.provider === 'linkedin_ads' && (account.connectionStatus !== 'active' || endsSoon) && account.pausedReason !== 'platform_deletion' && (
        <Card className="block p-4">
          <ConnectLinkedIn slug={linkedinReconnect.slug} another reconnect />
        </Card>
      )}
      {tiktokReconnect && canManage && account.provider === 'tiktok_ads' && account.connectionStatus !== 'active' && account.pausedReason !== 'platform_deletion' && (
        <Card className="block p-4">
          <ConnectTikTok slug={tiktokReconnect.slug} another reconnect />
        </Card>
      )}
      {xReconnect && canManage && account.provider === 'x_ads' && account.connectionStatus !== 'active' && account.pausedReason !== 'platform_deletion' && (
        <Card className="block p-4">
          <ConnectX slug={xReconnect.slug} another reconnect />
        </Card>
      )}
      {(account.connectionStatus !== 'active' || endsSoon) && !canManage && account.pausedReason !== 'platform_deletion' && (
        <p className="text-sm text-muted-foreground" role="status">
          {t('paused.noReconnect')}
        </p>
      )}
      {!ready ? (
        account.lastErrorKind === null && (
          <p className="text-sm text-muted-foreground" role="status">
            {awaitsFirstSync(account) ? t('firstSync') : t('noFiguresYet')}
          </p>
        )
      ) : (
        <>
          <RangeControl value={range} range={days} onChange={onRange} />
          {summary.error ? (
            <ErrorText>{errorMessage(summary.error)}</ErrorText>
          ) : !summary.data ? (
            <div className="space-y-4">
              <CardSkeleton />
              <TableSkeleton columns={4} />
            </div>
          ) : (
            <>
              <Totals summary={summary.data} currency={currency} canManage={canManage} period={{ kind: range, from: days.from, to: days.to }} slug={slug} crmOn={crmOn} {...(onOpenSettings ? { onChooseResult: onOpenSettings } : {})} />
              {summary.data.days.length > 0 && (
                <AdsDailySpendChart
                  days={summary.data.days}
                  currency={currency}
                  rangeLabel={t(`ranges.${range}`)}
                  from={summary.data.from}
                  to={summary.data.to}
                  syncedThrough={summary.data.syncedThrough}
                  settledThrough={summary.data.settledThrough}
                  backfillFrom={account.backfillFrom}
                />
              )}
              <AdsManagedSpendCard month={range === 'lastMonth' ? days.from.slice(0, 7) : todayIn(account.timeZone, now).slice(0, 7)} />
              {canManage && <AdsCommittedStrip account={account} month={todayIn(account.timeZone, now).slice(0, 7)} />}
              {summary.data.days.length === 0 ? (
                <Empty title={t('noSpend')} hint={t('noSpendHint')} />
              ) : (
                <Breakdowns
                  summary={summary.data}
                  currency={currency}
                  booksSlot={
                    financeOn ? (
                      <AdsBooksStrip account={account} slug={slug} months={summary.data.months} todayMonth={todayIn(account.timeZone, now).slice(0, 7)} financeOn={financeOn} shellEntityId={shellEntityId} />
                    ) : undefined
                  }
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

export function AdsPage() {
  const t = useTranslations('ads');
  const navigate = useNavigate();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const search: AdsSearch = useSearch({ strict: false });
  const config = getConfig();
  const sandbox = Boolean(config.ads?.sandbox);
  // Connecting an ad account for reading offers Meta, Google, LinkedIn, TikTok, and X where configured; connecting one to run ads is offered apart, to the owner, on the card of running ads.
  const readOAuth = adReadOAuthProviders(config);
  const metaOffered = readOAuth.includes('meta_ads');
  const googleOffered = readOAuth.includes('google_ads');
  const linkedinOffered = readOAuth.includes('linkedin_ads');
  const tiktokOffered = readOAuth.includes('tiktok_ads');
  const xOffered = readOAuth.includes('x_ads');
  const writeOffer = adWriteOffer(config);
  useModulesVersion(); // the apps of the org can change while this screen is open
  const installed = installedModules();
  const financeOn = installed.includes('finance');
  const crmOn = installed.includes('crm');
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const canManage = role === 'owner' || role === 'admin';
  const [adding, setAdding] = useState(false);
  // After "Refresh now" the account is asked for again every few seconds for a while, so the finished run shows up.
  const [watchUntil, setWatchUntil] = useState(0);
  const accounts = useQuery({
    ...orpc.ads.accounts.queryOptions(),
    refetchInterval: (query) => {
      if (Date.now() < watchUntil) return REFRESH_POLL_MS;
      // A first sync lands within seconds of connecting, slice by slice: ask again while it is awaited and for a minute after
      // each run seen, a couple of minutes at the most, then leave it to the next visit.
      const now = Date.now();
      const waiting = query.state.data?.some((a) => awaitsFirstSync(a) || recentlyRan(a, now)) && query.state.dataUpdateCount + query.state.errorUpdateCount < FIRST_SYNC_POLL_LIMIT;
      return waiting ? FIRST_SYNC_POLL_MS : false;
    },
  });
  // Owners and admins choose among the org's legal entities when it has several.
  const entities = useQuery({ ...orpc.legalEntities.list.queryOptions(), enabled: canManage });
  const list = accounts.data ?? [];
  const account = list.find((a) => a.id === search.account) ?? list[0];
  // The Ads settings (#3640) are for owners and admins; anyone else asking for them gets the figures.
  const inSettings = canManage && search.settings === true;
  const settingsTab: AdsSettingsTab = search.tab ?? 'account';
  const go = (next: AdsSearch) => void navigate({ to: '/$slug/ads', params: { slug }, search: { ...(inSettings ? { settings: true as const } : {}), ...next } });
  // The account and the period travel to the settings and back, so a trip there does not reset the figures the owner was reading.
  const keep: AdsSearch = { ...(account ? { account: account.id } : {}), ...(search.range ? { range: search.range } : {}) };
  const openSettings = () => void navigate({ to: '/$slug/ads', params: { slug }, search: { settings: true, ...keep } });
  const range = search.range ?? DEFAULT_ADS_RANGE;
  const connected = (adAccountId: string) => {
    setAdding(false);
    go({ account: adAccountId, ...(search.range ? { range: search.range } : {}) });
  };
  const connectAnother = inSettings && (sandbox || metaOffered || googleOffered || tiktokOffered || linkedinOffered || xOffered) && list.length > 0;
  return (
    <PageCanvas>
      <PageHeader
        title={inSettings ? t('adsSettings.title') : t('title')}
        subtitle={inSettings ? t('adsSettings.subtitle') : t('subtitle')}
        actions={
          inSettings ? (
            <div className="flex flex-wrap gap-2">
              {connectAnother && (
                <Button variant="default" size="lg" className={TOUCH_BUTTON} data-testid="ads-connect-button" onClick={() => setAdding(true)}>
                  {t('connectDialog.addAnother')}
                </Button>
              )}
              <Link to="/$slug/ads" params={{ slug }} search={keep} className={buttonVariants({ variant: 'outline', size: 'lg' })} data-testid="ads-settings-back">
                {t('adsSettings.back')}
              </Link>
            </div>
          ) : canManage && list.length > 0 ? (
            <Link to="/$slug/ads" params={{ slug }} search={{ settings: true, ...keep }} className={buttonVariants({ variant: 'outline', size: 'lg' })} data-testid="ads-settings-link">
              {t('adsSettings.link')}
            </Link>
          ) : undefined
        }
      />
      {!inSettings && list.length > 0 && <AdsRunStatus slug={slug} canManage={canManage} />}
      {accounts.error ? (
        <ErrorText>{errorMessage(accounts.error)}</ErrorText>
      ) : !accounts.data || me.isPending ? (
        // The role decides what the screen offers, so it waits for it: an owner is never shown "an owner connects it".
        <div className="space-y-4">
          <CardSkeleton />
          <TableSkeleton columns={4} />
        </div>
      ) : list.length === 0 || !account ? (
        <div className="space-y-8">
          {/* A permission still being removed at the platform stays on screen when the last ad account is gone (disconnect, then erase). */}
          {canManage && <AdsRevokeNotice />}
          <AdsEmpty canManage={canManage} sandbox={sandbox} meta={metaOffered ? { slug } : undefined} google={googleOffered ? { slug } : undefined} tiktok={tiktokOffered ? { slug } : undefined} linkedin={linkedinOffered ? { slug } : undefined} x={xOffered ? { slug } : undefined} entities={entities.data ?? []} onConnected={connected} />
          <AdsConversionsPanel canManage={canManage} accounts={list} />
        </div>
      ) : inSettings ? (
        <div className="space-y-6">
          <AdsConnectDialog
            open={adding}
            onOpenChange={setAdding}
            sandbox={sandbox}
            meta={metaOffered ? { slug } : undefined}
            google={googleOffered ? { slug } : undefined}
            tiktok={tiktokOffered ? { slug } : undefined}
            linkedin={linkedinOffered ? { slug } : undefined}
            x={xOffered ? { slug } : undefined}
            entities={entities.data ?? []}
            onConnected={connected}
            another
          />
          <Tabs
            value={settingsTab}
            onValueChange={(value) => go({ ...keep, tab: value as AdsSettingsTab })}
            className="space-y-4"
            data-testid="ads-settings-tabs"
          >
            <div className="scroll-fade-x overflow-x-auto [scroll-padding-inline:0.75rem]">
              <TabsList className="inline-flex h-auto min-w-max flex-nowrap justify-start gap-1">
                <TabsTrigger value="account" className="flex-none px-3 py-1.5 max-md:min-h-11">
                  {t('adsSettings.tabs.account')}
                </TabsTrigger>
                <TabsTrigger value="running" className="flex-none px-3 py-1.5 max-md:min-h-11">
                  {t('adsSettings.tabs.running')}
                </TabsTrigger>
                <TabsTrigger value="alerts" className="flex-none px-3 py-1.5 max-md:min-h-11">
                  {t('adsSettings.tabs.alerts')}
                </TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="account" className="space-y-6">
              {list.length > 1 && (
                <Field label={t('accountLabel')} className="max-w-sm">
                  {(control) => (
                    <NativeSelect {...control} className="w-full" value={account.id} onChange={(e) => go({ account: e.target.value, ...(search.range ? { range: search.range } : {}) })}>
                      {list.map((a) => (
                        <NativeSelectOption key={a.id} value={a.id}>
                          {a.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              )}
              <AccountPanel
                key={account.id}
                account={account}
                range={range}
                onRange={(kind) => go({ ...(search.account ? { account: search.account } : {}), range: kind })}
                role={role}
                entities={entities.data ?? []}
                financeOn={financeOn}
                crmOn={crmOn}
                slug={slug}
                reconnect={metaOffered ? { slug } : undefined}
                googleReconnect={googleOffered ? { slug } : undefined}
                linkedinReconnect={linkedinOffered ? { slug } : undefined}
                tiktokReconnect={tiktokOffered ? { slug } : undefined}
                xReconnect={xOffered ? { slug } : undefined}
                onRequested={() => setWatchUntil(Date.now() + REFRESH_WATCH_MS)}
                section="settings"
                onOpenSettings={openSettings}
              />
            </TabsContent>

            <TabsContent value="running" className="space-y-6">
              <AdsWriteCard role={role} accounts={list} slug={slug} offer={writeOffer} />
              <AdsAutopilotCard role={role} accounts={list} slug={slug} selectedAccountId={account.id} />
              <AdsStyleProfileCard role={role} />
            </TabsContent>

            <TabsContent value="alerts">
              <AdsFlagSettingsCard />
            </TabsContent>
          </Tabs>
        </div>
      ) : (
        <div className="space-y-8">
          <AdsWeeklyNoteCard slug={slug} />
          {canManage && <AdsFlagsCard slug={slug} accounts={list} currentSearch={keep} />}
          {list.length > 1 && (
            <Field label={t('accountLabel')} className="max-w-sm">
              {(control) => (
                <NativeSelect {...control} className="w-full" value={account.id} onChange={(e) => go({ account: e.target.value, ...(search.range ? { range: search.range } : {}) })}>
                  {list.map((a) => (
                    <NativeSelectOption key={a.id} value={a.id}>
                      {a.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>
          )}
          <AccountPanel
            key={account.id}
            account={account}
            range={range}
            onRange={(kind) => go({ ...(search.account ? { account: search.account } : {}), range: kind })}
            role={role}
            entities={entities.data ?? []}
            financeOn={financeOn}
            crmOn={crmOn}
            slug={slug}
            reconnect={metaOffered ? { slug } : undefined}
            googleReconnect={googleOffered ? { slug } : undefined}
            linkedinReconnect={linkedinOffered ? { slug } : undefined}
            tiktokReconnect={tiktokOffered ? { slug } : undefined}
            xReconnect={xOffered ? { slug } : undefined}
            onRequested={() => setWatchUntil(Date.now() + REFRESH_WATCH_MS)}
            section="figures"
            onOpenSettings={openSettings}
          />
          {canManage && <AdsAutopilotCard role={role} accounts={list} slug={slug} selectedAccountId={account.id} />}
          <AdsConversionsPanel canManage={canManage} accounts={list} />
        </div>
      )}
    </PageCanvas>
  );
}
