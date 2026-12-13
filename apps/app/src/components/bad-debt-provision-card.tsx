// SPDX-License-Identifier: AGPL-3.0-only
// The year-end bad-debt provision worksheet on the Kế toán Tổng quan of a company (#8159, slice 1): for a reporting date, each overdue invoice with the share that applies (Circular 48/2019/TT-BTC Art. 6 cl. 2 pt. a,
// with the article next to the share), the required provision, the 2293 balance the books hold and the top-up or release, and the person may type another share for a line (shown as overridden). A WORKSHEET: nothing is
// posted or stored, the card says so on its face and labels every figure provisional until the accountant confirms it (#61). The entry (Dr 642 / Cr 2293, or the reverse) is the existing general journal voucher
// form pre-filled; the person posts it and an owner approves it in the Inbox. Every role reads; only a role that may enter a voucher sees the button. AI part: none, the worksheet is deterministic.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { BadDebtProvision } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { badDebtVoucher, badDebtVoucherToJournalCopy, postedBadDebtProvision } from '../lib/bad-debt-provision-voucher.ts';
import { defaultFxDate } from '../lib/fx-revaluation.ts';
import type { JournalCopy } from '../lib/journal-voucher.ts';
import { canEnterVoucher } from '../lib/vouchers.ts';
import { JournalVoucherFormPanel } from '../routes/journal-voucher.tsx';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';

const FIELD = 'min-h-11 md:min-h-8';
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

function BadDebtTable({ data, texts, bad, onType }: { data: BadDebtProvision; texts: Readonly<Record<string, string>>; bad: ReadonlySet<string>; onType: (documentId: string, text: string) => void }) {
  const t = useTranslations('financeOverview.badDebt');
  const bands = useTranslations('financeOverview.receivableReview.band');
  const f = useFormat();
  return (
    <div data-testid="bad-debt-table">
      <Alert role="note" className="mb-3" data-testid="bad-debt-rule">
        <AlertDescription>{t('rule', { source: data.rule.source, from: f.date(data.rule.validFrom), to: f.date(data.rule.validTo) })}</AlertDescription>
      </Alert>
      {data.rule.expired && (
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
                  <span className="block text-xs text-subtle-foreground" data-testid="bad-debt-article">{r.tablePercent === null ? t('noTableRate') : t('tableRate', { percent: r.tablePercent, source: data.rule.source })}</span>
                </TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">{f.money(r.amountDue)}</TableCell>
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
                <TableCell className="py-2 px-0 text-right font-sans tabular-nums whitespace-nowrap">{f.money(r.provision)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm" data-testid="bad-debt-totals">
        <dt className="text-subtle-foreground">{t('required')}</dt>
        <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid="bad-debt-required">{f.money(data.required)}</dd>
        <dt className="text-subtle-foreground">{t('existing')}</dt>
        <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid="bad-debt-existing">{f.money(data.existing)}</dd>
        <dt className="font-medium">{t(`kind.${data.kind}`)}</dt>
        <dd className="text-right font-sans font-medium tabular-nums whitespace-nowrap" data-testid="bad-debt-difference">{f.money(data.difference)}</dd>
      </dl>
      {data.undated !== '0' && <p className="mt-2 text-xs text-subtle-foreground" data-testid="bad-debt-undated">{t('undated', { amount: f.money(data.undated) })}</p>}
    </div>
  );
}

export function BadDebtProvisionCard({ slug, legalEntityId, ready, today = new Date() }: { slug: string; legalEntityId?: string | undefined; ready: boolean; today?: Date }) {
  const t = useTranslations('financeOverview.badDebt');
  const f = useFormat();
  const [asOf, setAsOf] = useState(() => defaultFxDate(today));
  const [texts, setTexts] = useState<Record<string, string>>({});
  // The pre-filled general journal voucher panel opened from the worksheet; nothing is posted until approved in the Inbox.
  const [voucherOpen, setVoucherOpen] = useState<{ seq: number; copy: JournalCopy } | null>(null);
  // What was last asked: the card reads on the first look and again only when the user presses the button, so typing never fires a read.
  const [asked, setAsked] = useState<{ asOf: string; overrides: Array<{ documentId: string; percent: string }> }>(() => ({ asOf: defaultFxDate(today), overrides: [] }));
  // Another legal entity starts from empty: what was typed for one entity never rides to the next. Reset during render, so the first paint of the new entity is already clean.
  const [seenEntity, setSeenEntity] = useState(legalEntityId);
  if (seenEntity !== legalEntityId) {
    setSeenEntity(legalEntityId);
    setTexts({});
    setVoucherOpen(null);
    setAsked({ asOf, overrides: [] });
  }
  const { invalid } = overridesOf(texts);
  const bad = new Set(invalid);
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(asOf);
  const canAsk = dateOk && invalid.length === 0;
  const input = { ...asked, ...(legalEntityId ? { legalEntityId } : {}) };
  const read = useQuery({ ...orpc.financeBadDebtProvision.get.queryOptions({ input }), enabled: ready, retry: false });
  const org = useQuery(orpc.org.get.queryOptions());
  const data = read.data;
  const entryDate = data?.asOf ?? asked.asOf;
  const journal = useQuery({
    ...orpc.journal.list.queryOptions({ input: { from: entryDate, to: entryDate, ...(legalEntityId ? { legalEntityId } : {}) } }),
    enabled: ready && Boolean(data),
    retry: false,
  });
  const canPropose = canEnterVoucher(org.data?.role);
  const posted = data && journal.data ? postedBadDebtProvision(journal.data, data.asOf) : null;
  const voucherResult = data ? badDebtVoucher(data, { body: t('voucher.description'), memo: t('voucher.memo', { count: String(data.rows.length), overrides: String(data.overrideCount) }), expiredNote: t('voucher.expiredNote') }) : null;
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
            {t('subtitleInfo')}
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
          <Button type="button" className="min-h-11 md:min-h-8" disabled={!canAsk || read.isFetching} onClick={() => ask()} data-testid="bad-debt-work-out">
            {t('workOut')}
          </Button>
          {!canAsk && <span className="text-xs text-destructive" role="alert">{t('invalidInput')}</span>}
        </div>
        <p className="mt-1 text-xs text-subtle-foreground">{t('overrideHint')}</p>
        {read.isError && <ErrorText>{errorMessage(read.error)}</ErrorText>}
        {data && (
          <div className="mt-4">
            <BadDebtTable data={data} texts={texts} bad={bad} onType={(id, text) => setTexts({ ...texts, [id]: text })} />
            <div className="mt-4 space-y-2 border-t pt-4" data-testid="bad-debt-voucher-section">
              {posted ? (
                <Alert role="status" data-testid="bad-debt-posted">
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {posted.voucher?.code
                        ? t('voucher.postedWithCode', { code: posted.voucher.code, date: f.date(data.asOf) })
                        : t('voucher.posted', { date: f.date(data.asOf) })}
                    </span>
                    <Link
                      to="/o/$slug/journal"
                      params={{ slug }}
                      search={{ from: posted.entryDate, to: posted.entryDate }}
                      hash={`entry-${posted.id}`}
                      className={`${buttonVariants({ variant: 'outline', size: 'sm' })} min-h-11 md:min-h-8`}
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
                    className="min-h-11 md:min-h-8"
                    disabled={!voucherResult.ok}
                    aria-describedby={voucherResult.ok ? undefined : 'bad-debt-voucher-block'}
                    onClick={() => {
                      if (!voucherResult.ok) return;
                      setVoucherOpen((prev) => ({ seq: (prev?.seq ?? 0) + 1, copy: badDebtVoucherToJournalCopy(voucherResult.voucher, data.rule.expired ? `${t('voucher.note')} ${t('voucher.expiredNote')}` : t('voucher.note')) }));
                    }}
                    data-testid="bad-debt-propose-button"
                  >
                    {t('voucher.button')}
                  </Button>
                  {!voucherResult.ok && (
                    <p id="bad-debt-voucher-block" className="text-xs text-subtle-foreground" data-testid="bad-debt-voucher-block" data-block={voucherResult.block}>
                      {t(`voucher.blocks.${voucherResult.block}`)}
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
      {voucherOpen && data && (
        <JournalVoucherFormPanel
          key={`bad-debt-${data.asOf}-${data.legalEntityId}-${voucherOpen.seq}`}
          slug={slug}
          copyFrom={voucherOpen.copy}
          onClose={() => setVoucherOpen(null)}
        />
      )}
    </section>
  );
}
