// SPDX-License-Identifier: AGPL-3.0-only
// The year-end bad-debt provision worksheet on the Kế toán Tổng quan of a company (#8159, slice 1): for a reporting date, each overdue invoice with the share that applies (Circular 48/2019/TT-BTC Art. 6 cl. 2 pt. a,
// with the article next to the share), the required provision, the 2293 balance the books hold and the top-up or release, and the person may type another share for a line (shown as overridden). A WORKSHEET: nothing is
// posted or stored, the card says so on its face and labels every figure provisional until the accountant confirms it (#61). The entry (Dr 642 / Cr 2293, or the reverse) is the existing general journal voucher
// form pre-filled; the person posts it and an owner approves it in the Inbox. Every role reads; only a role that may enter a voucher sees the button. AI part: none, the worksheet is deterministic.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  isGlobalPack,
  isInternationalRegime,
  type BadDebtAccounts,
  type BadDebtProvision,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  badDebtMinorUnits,
  badDebtVoucher,
  badDebtVoucherToJournalCopy,
  postedBadDebtProvision,
  resolveBadDebtAccounts,
  type BadDebtVoucherBlock,
} from '../lib/bad-debt-provision-voucher.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import { defaultFxDate } from '../lib/fx-revaluation.ts';
import type { JournalCopy } from '../lib/journal-voucher.ts';
import { canEnterVoucher } from '../lib/vouchers.ts';
import { JournalVoucherFormPanel } from '../routes/journal-voucher.tsx';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';

const FIELD = 'min-h-11 md:min-h-8 pointer-coarse:min-h-11';
// A percent from 0 to 100 with up to two decimals, a dot for the decimals; the server checks it again.
const PERCENT = /^(100(\.0{1,2})?|\d{1,2}(\.\d{1,2})?)$/;

// The overrides the person typed: a line with text is an override, an empty one is none; `invalid` lists the document ids whose text is not a percent.
export function overridesOf(texts: Readonly<Record<string, string>>): { overrides: Array<{ documentId: string; percent: string }>; invalid: string[] } {
  const overrides: Array<{ documentId: string; percent: string }> = [];
  const invalid: string[] = [];
  for (const [documentId, raw] of Object.entries(texts)) {
    const text = raw.trim();
    if (text === '') continue;
    if (PERCENT.test(text)) overrides.push({ documentId, percent: text });
    else invalid.push(documentId);
  }
  overrides.sort((a, b) => a.documentId.localeCompare(b.documentId));
  return { overrides, invalid };
}

function globalRuleKey(regime: BadDebtProvision['regime']): 'us_gaap' | 'uk_gaap' | 'ifrs_sme' | 'default' {
  if (regime === 'us_gaap' || regime === 'uk_gaap' || regime === 'ifrs_sme') return regime;
  return 'default';
}

function BadDebtTable({
  data,
  texts,
  bad,
  onType,
  isGlobalView,
  bookCurrency,
  accounts,
}: {
  data: BadDebtProvision;
  texts: Readonly<Record<string, string>>;
  bad: ReadonlySet<string>;
  onType: (documentId: string, text: string) => void;
  isGlobalView: boolean;
  bookCurrency: string;
  accounts: BadDebtAccounts;
}) {
  const t = useTranslations('financeOverview.badDebt');
  const bands = useTranslations('financeOverview.receivableReview.band');
  const f = useFormat();
  const money = (value: string) => f.money(value, bookCurrency);
  return (
    <div data-testid="bad-debt-table">
      <Alert role="note" className="mb-3" data-testid="bad-debt-rule">
        <AlertDescription>
          {isGlobalView
            ? t(`ruleGlobal.${globalRuleKey(data.regime)}`, { expense: accounts.expense, provision: accounts.provision })
            : t('rule', { source: data.rule.source, from: f.date(data.rule.validFrom), to: f.date(data.rule.validTo) })}
        </AlertDescription>
      </Alert>
      {!isGlobalView && data.rule.expired && (
        <Alert role="alert" className="mb-3" data-testid="bad-debt-expired">
          <AlertDescription>{t('expired')}</AlertDescription>
        </Alert>
      )}
      {data.truncated && (
        <Alert role="note" className="mb-3" data-testid="bad-debt-truncated">
          <AlertDescription>{t('truncated')}</AlertDescription>
        </Alert>
      )}
      {data.rows.length === 0 ? (
        <p className="py-3 text-sm text-subtle-foreground" data-testid="bad-debt-empty">{t('empty')}</p>
      ) : (
        <Table className="min-w-[52rem] [&_td]:whitespace-normal">
          <TableCaption className="sr-only">{t('tableCaption')}</TableCaption>
          <TableHeader>
            <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
              <TableHead scope="col" className="py-2 pr-3 pl-0 font-medium text-subtle-foreground">{t('col.invoice')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 font-medium text-subtle-foreground">{t('col.due')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 font-medium text-subtle-foreground">{t('col.band')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('col.amount')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('col.rate')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 font-medium text-subtle-foreground">{t('col.override')}</TableHead>
              <TableHead scope="col" className="py-2 px-0 text-right font-medium text-subtle-foreground">{t('col.provision')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.rows.map((r) => (
              <TableRow key={r.documentId} data-testid="bad-debt-row" data-overridden={r.overridden ? 'true' : 'false'}>
                <TableCell className="py-2 pr-3 pl-0">
                  {r.partyName}
                  <span className="block text-xs text-subtle-foreground">{r.series} {r.number}</span>
                </TableCell>
                <TableCell className="py-2 pr-3 pl-0 whitespace-nowrap">
                  {f.date(r.dueDate)}
                  <span className="block text-xs text-subtle-foreground">{t('overdue', { months: String(r.monthsOverdue), days: String(r.daysOverdue) })}</span>
                </TableCell>
                <TableCell className="py-2 pr-3 pl-0">
                  {bands(r.band)}
                  <span className="block text-xs text-subtle-foreground" data-testid="bad-debt-article">
                    {r.tablePercent === null
                      ? isGlobalView
                        ? t('noTableRateGlobal')
                        : t('noTableRate')
                      : isGlobalView
                        ? t('tableRateGlobal', { percent: r.tablePercent, source: data.rule.source })
                        : t('tableRate', { percent: r.tablePercent, source: data.rule.source })}
                  </span>
                </TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">{money(r.amountDue)}</TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">
                  {r.percent}%
                  {r.overridden && <span className="ml-1 rounded border px-1 text-xs font-semibold" data-testid="bad-debt-overridden">{t('overriddenBadge')}</span>}
                </TableCell>
                <TableCell className="py-2 pr-3 pl-0">
                  <Label htmlFor={`bad-debt-ov-${r.documentId}`} className="sr-only">{t('overrideFor', { invoice: `${r.series} ${r.number}` })}</Label>
                  <Input
                    id={`bad-debt-ov-${r.documentId}`}
                    className={`${FIELD} w-24`}
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder={r.tablePercent ?? '0'}
                    value={texts[r.documentId] ?? (r.overridden ? r.percent : '')}
                    aria-invalid={bad.has(r.documentId)}
                    onChange={(e) => onType(r.documentId, e.target.value)}
                  />
                </TableCell>
                <TableCell className="py-2 px-0 text-right font-sans tabular-nums whitespace-nowrap">{money(r.provision)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm" data-testid="bad-debt-totals">
        <dt className="text-subtle-foreground">{t('required')}</dt>
        <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid="bad-debt-required">{money(data.required)}</dd>
        <dt className="text-subtle-foreground">{isGlobalView ? t('existingGlobal', { account: accounts.provision }) : t('existing')}</dt>
        <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid="bad-debt-existing">{money(data.existing)}</dd>
        <dt className="font-medium">{t(`kind.${data.kind}`)}</dt>
        <dd className="text-right font-sans font-medium tabular-nums whitespace-nowrap" data-testid="bad-debt-difference">{money(data.difference)}</dd>
      </dl>
      {!isZeroAmount(data.undated) && <p className="mt-2 text-xs text-subtle-foreground" data-testid="bad-debt-undated">{t('undated', { amount: money(data.undated) })}</p>}
    </div>
  );
}

export function BadDebtProvisionCard({ slug, legalEntityId, ready, today = new Date() }: { slug: string; legalEntityId?: string | undefined; ready: boolean; today?: Date }) {
  const t = useTranslations('financeOverview.badDebt');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const [asOf, setAsOf] = useState(() => defaultFxDate(today));
  const [texts, setTexts] = useState<Record<string, string>>({});
  // The pre-filled general journal voucher panel opened from the worksheet; nothing is posted until approved in the Inbox.
  const [voucherOpen, setVoucherOpen] = useState<{ seq: number; copy: JournalCopy } | null>(null);
  // What was last asked: the card reads on the first look and again only when the user presses the button, so typing never fires a read.
  const [asked, setAsked] = useState<{ asOf: string; overrides: Array<{ documentId: string; percent: string }> }>(() => ({ asOf: defaultFxDate(today), overrides: [] }));
  // Another tenant or legal entity starts from empty: what was typed for one scope never rides to the next. Reset during render so the first paint is already clean.
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId }));
  if (seenScope.slug !== slug || seenScope.legalEntityId !== legalEntityId) {
    const resetDate = defaultFxDate(today);
    setSeenScope({ slug, legalEntityId });
    setAsOf(resetDate);
    setTexts({});
    setVoucherOpen(null);
    setAsked({ asOf: resetDate, overrides: [] });
  }
  const { invalid } = overridesOf(texts);
  const bad = new Set(invalid);
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(asOf);
  const canAsk = dateOk && invalid.length === 0;
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak a previous org's Global pack, book currency, role, or draft voucher across a tenant switch.
  const orgMatchesSlug = org.data?.slug === slug;
  const orgMismatch = org.data?.slug !== undefined && org.data.slug !== slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const input = { ...asked, ...(legalEntityId ? { legalEntityId } : {}) };
  const read = useQuery({ ...orpc.financeBadDebtProvision.get.queryOptions({ input }), enabled: ready && !orgMismatch, retry: false });
  const scopedData = orgMismatch ? undefined : read.data;
  const isGlobalView =
    !orgMismatch && (scopedData?.regime !== undefined ? isInternationalRegime(scopedData.regime) : isGlobalOrg);
  const bookCurrency =
    (orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : undefined) ??
    scopedData?.bookCurrency ??
    orgCurrency;
  const accounts = resolveBadDebtAccounts(scopedData, { isGlobalPack: isGlobalView });
  const entryDate = scopedData?.asOf ?? asked.asOf;
  const journal = useQuery({
    ...orpc.journal.list.queryOptions({ input: { from: entryDate, to: entryDate, ...(legalEntityId ? { legalEntityId } : {}) } }),
    enabled: ready && !orgMismatch && Boolean(scopedData),
    retry: false,
  });
  const canPropose = !orgMismatch && canEnterVoucher(org.data?.role);
  const posted = scopedData && journal.data ? postedBadDebtProvision(journal.data, scopedData.asOf, accounts.provision) : null;
  const voucherResult =
    scopedData && !orgMismatch
      ? badDebtVoucher(scopedData, {
          body: t('voucher.description'),
          memo: t('voucher.memo', { count: String(scopedData.rows.length), overrides: String(scopedData.overrideCount) }),
          expiredNote: isGlobalView ? '' : t('voucher.expiredNote'),
          bookCurrency,
          accounts,
          isGlobalPack: isGlobalView,
        })
      : null;
  const blockMessage = (block: BadDebtVoucherBlock): string => {
    if (!isGlobalView && bookCurrency.trim().toUpperCase() === 'VND') {
      return t(`voucher.blocks.${block}`);
    }
    if (block === 'nothing_to_post') {
      return isGlobalView ? t('voucher.blocks.nothing_to_post_global', { account: accounts.provision }) : t('voucher.blocks.nothing_to_post');
    }
    if (block === 'negative_balance') {
      return isGlobalView ? t('voucher.blocks.negative_balance_global', { account: accounts.provision }) : t('voucher.blocks.negative_balance');
    }
    if (block === 'not_whole') {
      const decimals = badDebtMinorUnits(bookCurrency);
      return decimals === 0
        ? t('voucher.blocks.not_whole_zero_global', { account: accounts.provision, currency: bookCurrency })
        : t('voucher.blocks.not_whole_currency', { account: accounts.provision, currency: bookCurrency, decimals: String(decimals) });
    }
    return t(`voucher.blocks.${block}`);
  };
  const ask = () => {
    setVoucherOpen(null);
    setAsked({ asOf, overrides: overridesOf(texts).overrides });
  };
  return (
    <section aria-labelledby="overview-bad-debt" className="mt-8" data-testid="bad-debt-provision">
      <Card className="p-4">
        <div className="flex items-center gap-1.5">
          <h2 id="overview-bad-debt" className="text-sm font-semibold">{t('title')}</h2>
          <InfoPopover label={t('title')} side="bottom" align="start">
            {isGlobalView ? t('globalSubtitleInfo', { provision: accounts.provision }) : t('subtitleInfo')}
          </InfoPopover>
        </div>
        <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        <p className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded border px-1.5 py-0.5 font-semibold text-foreground" data-testid="bad-debt-badge">{t('badge')}</span>
          <span className="text-subtle-foreground" data-testid="bad-debt-provisional">{t('provisional')}</span>
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div>
            <Label htmlFor="bad-debt-date" className="text-xs">{t('date')}</Label>
            <DateInput id="bad-debt-date" className="mt-1 w-44" inputClassName={FIELD} value={asOf} aria-invalid={!dateOk} onChange={setAsOf} />
          </div>
          <Button type="button" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11" disabled={!canAsk || read.isFetching || orgMismatch} onClick={() => ask()} data-testid="bad-debt-work-out">
            {t('workOut')}
          </Button>
          {!canAsk && <span className="text-xs text-destructive" role="alert">{t('invalidInput')}</span>}
        </div>
        <p className="mt-1 text-xs text-subtle-foreground">{isGlobalView ? t('overrideHintGlobal') : t('overrideHint')}</p>
        {read.isError && !orgMismatch && <ErrorText>{errorMessage(read.error)}</ErrorText>}
        {scopedData && (
          <div className="mt-4">
            <BadDebtTable
              data={scopedData}
              texts={texts}
              bad={bad}
              onType={(id, text) => setTexts({ ...texts, [id]: text })}
              isGlobalView={isGlobalView}
              bookCurrency={bookCurrency}
              accounts={accounts}
            />
            <div className="mt-4 space-y-2 border-t pt-4" data-testid="bad-debt-voucher-section">
              {posted ? (
                <Alert role="status" data-testid="bad-debt-posted">
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {posted.voucher?.code
                        ? t('voucher.postedWithCode', { code: posted.voucher.code, date: f.date(scopedData.asOf) })
                        : t('voucher.posted', { date: f.date(scopedData.asOf) })}
                    </span>
                    <Link
                      to="/$slug/journal"
                      params={{ slug }}
                      search={{ from: posted.entryDate, to: posted.entryDate }}
                      hash={`entry-${posted.id}`}
                      className={`${buttonVariants({ variant: 'outline', size: 'sm' })} min-h-11 md:min-h-8 pointer-coarse:min-h-11`}
                      data-testid="bad-debt-posted-link"
                    >
                      {t('voucher.openEntry')}
                    </Link>
                  </AlertDescription>
                </Alert>
              ) : canPropose && voucherResult ? (
                <div className="flex flex-wrap items-center gap-3" data-testid="bad-debt-voucher-action">
                  <Button
                    type="button"
                    className="min-h-11 md:min-h-8 pointer-coarse:min-h-11"
                    disabled={!voucherResult.ok}
                    aria-describedby={voucherResult.ok ? undefined : 'bad-debt-voucher-block'}
                    onClick={() => {
                      if (!voucherResult.ok || orgMismatch) return;
                      setVoucherOpen((prev) => ({
                        seq: (prev?.seq ?? 0) + 1,
                        copy: badDebtVoucherToJournalCopy(
                          voucherResult.voucher,
                          !isGlobalView && scopedData.rule.expired ? `${t('voucher.note')} ${t('voucher.expiredNote')}` : t('voucher.note'),
                        ),
                      }));
                    }}
                    data-testid="bad-debt-propose-button"
                  >
                    {t('voucher.button')}
                  </Button>
                  {!voucherResult.ok && (
                    <p id="bad-debt-voucher-block" className="text-xs text-subtle-foreground" data-testid="bad-debt-voucher-block" data-block={voucherResult.block}>
                      {blockMessage(voucherResult.block)}
                    </p>
                  )}
                </div>
              ) : null}
              <p className="text-xs text-subtle-foreground" data-testid="bad-debt-inbox-disclosure">{t('voucher.inboxNote')}</p>
              <p className="text-xs text-subtle-foreground" data-testid="bad-debt-reversal-disclosure">{t('voucher.reversalNote')}</p>
            </div>
          </div>
        )}
      </Card>
      {voucherOpen && scopedData && !orgMismatch && (
        <JournalVoucherFormPanel
          key={`bad-debt-${slug}-${scopedData.asOf}-${scopedData.legalEntityId}-${voucherOpen.seq}`}
          slug={slug}
          copyFrom={voucherOpen.copy}
          onClose={() => setVoucherOpen(null)}
        />
      )}
    </section>
  );
}
