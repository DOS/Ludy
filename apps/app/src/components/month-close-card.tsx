// SPDX-License-Identifier: AGPL-3.0-only
// The month-close checklist card on the Kế toán screen: for the chosen legal entity and a month (the month before today by default), what is still open before the books of the
// month can be locked. Every item and every count comes from the books (finance.month_close) and has fixed text and a link to the screen where a person does it; the card shows all
// of them and does nothing itself. The finance coworker's short note, and the order it puts the open items in, are read from the same items by the model and hidden when there is no
// model, the AI budget is spent or its answer was refused, so the checklist never waits for it and looks the same with AI off, only in the fixed order and without the note.
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import { isGlobalPack, type MonthCloseItem, type MonthCloseKey } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Stepper, type StepperStep } from '@ludy/ui/components/stepper';
import { cn } from '@ludy/ui/lib/utils';
import { CardSkeleton, LoadError } from './ui.tsx';
import { useChosenEntity } from './entity-switcher.tsx';
import { normalizeOrgCurrency, useOrgCurrency } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import {
  buildMonthCloseSignoffCsv,
  downloadCloseReadinessCsv,
  monthCloseSignoffCsvFilename,
} from '../lib/close-readiness-csv.ts';
import { formatMoney } from '../lib/format.ts';
import {
  COUNTED_ITEMS,
  closeMonths,
  defaultCloseMonth,
  filterMonthCloseItems,
  monthClosePhaseStates,
  orderItems,
} from '../lib/month-close.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';

// 44 px high on every screen: a link of the checklist is a target a thumb has to hit.
const LINK_CLASS = 'inline-flex min-h-11 items-center text-sm text-link hover:underline';

// The screen where a person does the item.
function ItemLink({ item, month, slug, children }: { item: MonthCloseItem; month: string; slug: string; children: ReactNode }) {
  const params = { slug };
  switch (item.key) {
    case 'proposals':
      return <Link to="/$slug/inbox" params={params} search={{ status: 'pending' }} className={LINK_CLASS}>{children}</Link>;
    case 'invoices':
      return <Link to="/$slug/portal-invoices" params={params} search={item.period ? { period: item.period, ...(item.direction === 'sale' ? { direction: 'sale' as const } : {}) } : {}} className={LINK_CLASS}>{children}</Link>;
    case 'bank':
      return <Link to="/$slug/bank" params={params} search={{ month }} className={LINK_CLASS}>{children}</Link>;
    case 'cash':
      return <Link to="/$slug/vouchers" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'advances':
      return <Link to="/$slug/accounting" params={params} search={{ tab: 'books' }} hash="overview-staff-advances" className={LINK_CLASS}>{children}</Link>;
    case 'marketplace':
      return <Link to="/$slug/marketplace" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'stock':
      return <Link to="/$slug/stock" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'vat':
      return <Link to="/$slug/vat" params={params} search={item.period ? { period: item.period } : {}} className={LINK_CLASS}>{children}</Link>;
    case 'depreciation':
      return <Link to="/$slug/fixed-assets" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'opening_depreciation':
      return <Link to="/$slug/fixed-assets" params={params} className={LINK_CLASS}>{children}</Link>;
    case 'lock':
      return <Link to="/$slug/ledger" params={params} className={LINK_CLASS}>{children}</Link>;
  }
}

function monthCloseItemLabel(
  item: MonthCloseItem,
  isGlobal: boolean,
  t: ReturnType<typeof useTranslations<'financeOverview.monthClose'>>,
): string {
  const open = item.count > 0;
  return open
    ? isGlobal && (item.key === 'cash' || item.key === 'advances' || item.key === 'opening_depreciation')
      ? t(`items.${item.key}.openGlobal`, { count: item.count })
      : t(`items.${item.key}.open`, { count: item.count })
    : t(`items.${item.key}.done`);
}

function Row({
  item,
  month,
  slug,
  bookCurrency,
  isGlobal,
}: {
  item: MonthCloseItem;
  month: string;
  slug: string;
  bookCurrency: string;
  isGlobal: boolean;
}) {
  const t = useTranslations('financeOverview.monthClose');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const open = item.count > 0;
  const counted = COUNTED_ITEMS.includes(item.key);
  const bankMismatch = item.key === 'bank' ? item.bankBalanceMismatch : undefined;
  const label = monthCloseItemLabel(item, isGlobal, t);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border py-1 first:border-t-0" data-testid={`month-close-item-${item.key}`} data-open={open || Boolean(bankMismatch) ? 'true' : 'false'}>
      <span className={cn('inline-flex min-h-11 min-w-16 items-center justify-center rounded-md px-2 text-xs font-medium', open || bankMismatch ? 'bg-warning/15 text-warning' : 'bg-success/15 text-success')}>
        {counted && open ? <span className="font-mono text-sm tabular-nums" data-testid={`month-close-count-${item.key}`}>{item.count}</span> : open || bankMismatch ? t('status.open') : t('status.done')}
      </span>
      <div className="min-w-0 flex-1">
        <span className="text-sm text-foreground">{label}</span>
        {bankMismatch && (
          <p className="mt-0.5 text-xs text-warning" data-testid="month-close-bank-balance-mismatch">
            {t('items.bank.balanceMismatch', {
              count: bankMismatch.count,
              difference: formatMoney(bankMismatch.difference, locale, bookCurrency),
            })}
          </p>
        )}
      </div>
      {(open || bankMismatch) && (
        <ItemLink item={item} month={month} slug={slug}>
          {t(`items.${item.key}.link`)}
        </ItemLink>
      )}
    </li>
  );
}

// The coworker's note and order: nothing at all unless it came back used, so with AI off the card has no gap and no notice. `open` names the open items on screen: the note is
// asked again whenever that set changes, so it never sits beside items it was not written from (the server keeps a note by the open items, so asking again costs no model call either).
function useNote(input: { month: string; legalEntityId?: string }, ready: boolean, open: string) {
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.financeMonthClose.explain.queryOptions({ input: { ...input, lang } });
  const note = useQuery({ ...base, queryKey: [...base.queryKey, open], enabled: ready, staleTime: Infinity, retry: false });
  return note.data?.ai === 'used' && note.data.text ? { text: note.data.text, order: note.data.order as MonthCloseKey[] } : null;
}

export function MonthCloseCard({ slug, today = new Date() }: { slug: string; today?: Date }) {
  const t = useTranslations('financeOverview.monthClose');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const entity = useChosenEntity();
  const orgCurrency = useOrgCurrency();
  const [month, setMonth] = useState(() => defaultCloseMonth(today));
  const [exportStatus, setExportStatus] = useState<{ ok: boolean; text: string } | null>(null);
  // Reset local picker and export announcement immediately when switching tenant or legal entity.
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId: entity.legalEntityId }));
  if (seenScope.slug !== slug || seenScope.legalEntityId !== entity.legalEntityId) {
    setSeenScope({ slug, legalEntityId: entity.legalEntityId });
    setMonth(defaultCloseMonth(today));
    setExportStatus(null);
  }
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never fire queries or leak a previous org's Global pack, book currency, or checklist while org is pending or mismatched.
  const orgMatchesSlug = org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const bookCurrency = normalizeOrgCurrency(
    orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : orgCurrency,
  );
  const input = { month, ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}) };
  const live = useStreamLive();
  const checklist = useQuery({
    ...orpc.financeMonthClose.get.queryOptions({ input }),
    enabled: entity.ready && orgMatchesSlug,
    refetchInterval: orgMatchesSlug ? pollEvery(live, 60_000, SAFETY_POLL_MS) : false,
  });
  const data = orgMatchesSlug ? checklist.data : undefined;
  const visibleItems = data ? filterMonthCloseItems(data.items, { isGlobal: isGlobalOrg }) : [];
  // The note is written from which items are open on VN books (suppressed on Global orgs where VN-only items are filtered client-side so the model never references hidden VAT/invoice/marketplace items).
  const note = useNote(
    input,
    entity.ready && orgMatchesSlug && !isGlobalOrg && data !== undefined,
    data ? visibleItems.filter((item) => item.count > 0).map((item) => item.key).join(',') : '',
  );
  const items = data ? orderItems(visibleItems, isGlobalOrg ? [] : (note?.order ?? [])) : [];
  const openCount = items.filter((item) => item.count > 0 || (item.key === 'bank' && Boolean(item.bankBalanceMismatch))).length;
  const stepperSteps: StepperStep[] = data
    ? monthClosePhaseStates(visibleItems, { isGlobal: isGlobalOrg }).map((phase) => ({
        id: phase.id,
        label: phase.id === 'taxAssets' && isGlobalOrg ? t('stepper.stockAssets') : t(`stepper.${phase.id}`),
        status: phase.status,
      }))
    : [];
  const entityName =
    entity.entities?.find((entry) => entry.id === entity.legalEntityId)?.name ??
    entity.entities?.find((entry) => entry.isDefault)?.name ??
    slug;
  const exportButtonLabel = t('signoffCsv.button');
  // WCAG 2.5.3: aria-label begins verbatim with the visible button label in both EN and VI.
  const exportButtonAriaLabel = `${exportButtonLabel} (${month})`;
  const canExportSignoff = orgMatchesSlug && Boolean(data) && items.length > 0;
  const handleExportSignoffCsv = () => {
    if (!orgMatchesSlug || !data || items.length === 0) return;
    const csv = buildMonthCloseSignoffCsv({
      month,
      entityName,
      bookCurrency,
      isGlobal: isGlobalOrg,
      items,
      labels: {
        headers: {
          month: t('signoffCsv.headers.month'),
          pack: t('signoffCsv.headers.pack'),
          entity: t('signoffCsv.headers.entity'),
          currency: t('signoffCsv.headers.currency'),
          completionPct: t('signoffCsv.headers.completionPct'),
          openItemsTotal: t('signoffCsv.headers.openItemsTotal'),
          phase: t('signoffCsv.headers.phase'),
          phaseStatus: t('signoffCsv.headers.phaseStatus'),
          itemKey: t('signoffCsv.headers.itemKey'),
          status: t('signoffCsv.headers.status'),
          openCount: t('signoffCsv.headers.openCount'),
          details: t('signoffCsv.headers.details'),
        },
        packLabel: isGlobalOrg ? t('signoffCsv.packGlobal') : t('signoffCsv.packVn'),
        phaseLabel: (phaseId) => (phaseId === 'taxAssets' && isGlobalOrg ? t('stepper.stockAssets') : t(`stepper.${phaseId}`)),
        phaseStatusLabel: (status) => t(`signoffCsv.phaseStatus.${status}`),
        statusLabel: (open) => (open ? t('status.open') : t('status.done')),
        itemDetail: (item) => {
          const base = monthCloseItemLabel(item, isGlobalOrg, t);
          if (item.key === 'bank' && item.bankBalanceMismatch) {
            const mismatchText = t('items.bank.balanceMismatch', {
              count: item.bankBalanceMismatch.count,
              difference: formatMoney(item.bankBalanceMismatch.difference, locale, bookCurrency),
            });
            return `${base}. ${mismatchText}`;
          }
          return base;
        },
      },
    });
    const filename = monthCloseSignoffCsvFilename({ orgSlug: slug, month, isGlobal: isGlobalOrg });
    const downloaded = downloadCloseReadinessCsv(filename, csv);
    setExportStatus({
      ok: downloaded,
      text: downloaded ? t('signoffCsv.done', { filename }) : t('signoffCsv.failed'),
    });
  };
  return (
    <section className="mt-6" aria-labelledby="month-close-title" data-testid="month-close">
      <Card className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="month-close-title" className="text-sm font-semibold text-foreground">{t('title')}</h2>
            <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Link
              to="/$slug/accounting/month-end"
              params={{ slug }}
              className={LINK_CLASS}
              data-testid="month-close-open-hub"
            >
              {t('openHub')}
            </Link>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canExportSignoff}
              aria-label={exportButtonAriaLabel}
              className="h-auto min-h-11 gap-1.5 whitespace-normal py-2"
              onClick={handleExportSignoffCsv}
              data-testid="month-close-signoff-csv-btn"
            >
              <ProjectIcon name="download" className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{exportButtonLabel}</span>
            </Button>
            <label className="flex items-center gap-2 text-xs text-subtle-foreground">
              <span className="whitespace-nowrap">{t('month.label')}</span>
              <NativeSelect
                className="w-40 [&_select]:min-h-11"
                value={month}
                onChange={(e) => {
                  setMonth(e.target.value);
                  setExportStatus(null);
                }}
                data-testid="month-close-month"
              >
                {closeMonths(today).map((m) => (
                  <NativeSelectOption key={m} value={m}>
                    {t('month.option', { month: String(Number(m.slice(5))), year: m.slice(0, 4) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          </div>
        </div>
        <p
          role="status"
          aria-live="polite"
          data-testid="month-close-signoff-csv-status"
          className={
            exportStatus
              ? exportStatus.ok
                ? 'mt-2 text-xs text-success'
                : 'mt-2 text-xs text-destructive'
              : 'sr-only'
          }
        >
          {exportStatus?.text ?? ''}
        </p>
        {orgMatchesSlug && checklist.isError && <LoadError error={checklist.error} refetch={checklist.refetch} isFetching={checklist.isFetching} />}
        {!data && (!orgMatchesSlug || !checklist.isError) && (
          <div aria-busy="true" className="mt-3">
            <CardSkeleton />
          </div>
        )}
        {data && !isGlobalOrg && note && (
          <div className="mt-3 rounded-md bg-muted/50 p-3" data-testid="month-close-note">
            <p className="text-xs font-medium text-muted-foreground">{t('note.title')}</p>
            <p className="mt-1 text-sm text-foreground">{note.text}</p>
            <p className="mt-2 text-xs text-subtle-foreground">{t('note.hint')}</p>
          </div>
        )}
        {/* Mounted before the answer comes, so a screen reader announces the summary when it fills in. */}
        <p className="mt-3 text-xs text-subtle-foreground" role="status">
          {data ? (openCount === 0 ? t('allDone') : t('summary', { open: String(openCount), total: String(items.length) })) : ''}
        </p>
        {data && stepperSteps.length > 0 && (
          <Stepper
            tabIndex={0}
            className="mt-3"
            steps={stepperSteps}
            ariaLabel={t('stepper.label')}
            completedLabel={t('stepper.completed')}
            data-testid="month-close-stepper"
          />
        )}
        {data && (
          <ul className="mt-1">
            {items.map((item) => (
              <Row key={item.key} item={item} month={month} slug={slug} bookCurrency={bookCurrency} isGlobal={isGlobalOrg} />
            ))}
          </ul>
        )}
      </Card>
    </section>
  );
}
