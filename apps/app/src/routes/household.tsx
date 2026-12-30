// SPDX-License-Identifier: AGPL-3.0-only
// The books of a household business (#2517, plan docs/plan/stock-and-marketplaces.md section 8.5), for a legal entity of kind household: its profile (tax group, PIT method, trades, e-invoice
// registration, the representative's name) as dated rows, the books Circular 152 asks of its method, S1a-HKD, the sales listing, read from the ledger and downloaded as Excel, and for a household
// that pays by a percentage of revenue the quarterly worksheet 01/CNKD (#2518): revenue by trade, VAT and PIT, the tax the platforms already withheld. A worksheet, never filed by Ludy. A household is
// never asked for an account or a book: the profile decides which books it sees. The law behind a book is data still waiting for the accountant (#2520) and the screen says so. Owners and admins
// change the profile; every role reads the books.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HOUSEHOLD_CNKD_MONTHS,
  HOUSEHOLD_EXPENSE_GROUPS,
  HOUSEHOLD_TRADES,
  vietnamToday,
  type HouseholdDeductionAllocation,
  type HouseholdProfileSet,
  type HouseholdQttExpenseDecision,
  type HouseholdS2a,
  type HouseholdVatCut,
  type HouseholdYearToDate,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Card } from '@ludy/ui/components/card';
import { CollapsibleAlertBar } from '@ludy/ui/components/collapsible-alert-bar';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { DateInput } from '../components/date-input.tsx';
import { HtkkXmlDraftCard } from '../components/finance/htkk-xml-draft-card.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiFetch, client, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { cnkdAvailableFrom, cnkdDefaultMonth, cnkdDefaultPeriod, cnkdQuarterOpen, worksheetRequest } from '../lib/household-worksheet.ts';
import { useUrlTab } from '../lib/finance-nav-prefs.ts';
import { HouseholdCalendar } from './household-calendar-card.tsx';

const HOUSEHOLD_TABS = ['books', 'returns', 'profile'] as const;
const HOUSEHOLD_BOOK_KEYS = ['S1a', 'S2a', 'S2b', 'S2c', 'S2d', 'S2e'] as const;
type HouseholdBookKey = (typeof HOUSEHOLD_BOOK_KEYS)[number];

type Kind = 'month' | 'quarter' | 'year';

// 'YYYY-MM', 'YYYY-Qn' or 'YYYY': the period of the ledger reports.
function periodOf(kind: Kind, month: string, quarter: string, year: string): string {
  if (kind === 'month') return month;
  if (kind === 'quarter') return `${year}-Q${quarter}`;
  return year;
}

function S1aBook({ entityId }: { entityId: string }) {
  const t = useTranslations('household');
  const f = useFormat();
  const today = vietnamToday();
  const [kind, setKind] = useState<Kind>('month');
  const [month, setMonth] = useState(today.slice(0, 7));
  const [year, setYear] = useState(today.slice(0, 4));
  const [quarter, setQuarter] = useState(String(Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1));
  const period = periodOf(kind, month, quarter, year);
  const valid = /^20\d{2}(-(0[1-9]|1[0-2]|Q[1-4]))?$/.test(period);
  const book = useQuery({ ...orpc.household.s1a.queryOptions({ input: { legalEntityId: entityId, period } }), enabled: valid });
  const download = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`/api/export/household-s1a.xlsx?legalEntityId=${encodeURIComponent(entityId)}&period=${encodeURIComponent(period)}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('s1aFile', { period, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  return (
    <Card padding="md" className="mb-6 block" data-testid="household-s1a">
      <h2 className="text-sm font-semibold text-foreground">{t('s1aTitle')}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t('s1aHint')}</p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="household-kind">{t('periodKind')}</Label>
          <NativeSelect id="household-kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            <NativeSelectOption value="month">{t('kinds.month')}</NativeSelectOption>
            <NativeSelectOption value="quarter">{t('kinds.quarter')}</NativeSelectOption>
            <NativeSelectOption value="year">{t('kinds.year')}</NativeSelectOption>
          </NativeSelect>
        </div>
        {kind === 'month' && (
          <div className="space-y-1">
            <Label htmlFor="household-month">{t('kinds.month')}</Label>
            <DateInput id="household-month" kind="month" className="w-44" value={month} onChange={setMonth} />
          </div>
        )}
        {kind !== 'month' && (
          <div className="space-y-1">
            <Label htmlFor="household-year">{t('kinds.year')}</Label>
            <Input id="household-year" className="w-24" inputMode="numeric" maxLength={4} value={year} onChange={(e) => setYear(e.target.value)} />
          </div>
        )}
        {kind === 'quarter' && (
          <div className="space-y-1">
            <Label htmlFor="household-quarter">{t('kinds.quarter')}</Label>
            <NativeSelect id="household-quarter" value={quarter} onChange={(e) => setQuarter(e.target.value)}>
              {['1', '2', '3', '4'].map((q) => (
                <NativeSelectOption key={q} value={q}>{`Q${q}`}</NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <Button variant="outline" loading={download.isPending} disabled={!book.data} onClick={() => download.mutate()} data-testid="household-s1a-download">
          {t('download')}
        </Button>
      </div>
      {book.isLoading && valid && <CardSkeleton />}
      {book.error && <ErrorText>{errorMessage(book.error)}</ErrorText>}
      {download.error && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      {book.data && (
        <DataTable stickyFirstCol numeric={[3]} head={[t('columns.date'), t('columns.reference'), t('columns.description'), t('columns.amount')]}>
          {book.data.rows.map((r) => (
            <TableRow key={r.entryId}>
              <TableCell className="text-muted-foreground tabular-nums">{f.date(r.date)}</TableCell>
              <TableCell className="font-mono text-xs">{r.reference ?? ''}</TableCell>
              <TableCell className="text-foreground">
                {r.description}
                {r.reversal && (
                  <Badge variant="secondary" className="ml-2">
                    {t('reversal')}
                  </Badge>
                )}
              </TableCell>
              <TableCell className="text-right tabular-nums">{f.money(r.amount, 'VND')}</TableCell>
            </TableRow>
          ))}
          <TableRow>
            <TableCell className="font-medium text-foreground" colSpan={3}>
              {t('total')}
            </TableCell>
            <TableCell className="text-right font-medium tabular-nums" data-testid="household-s1a-total">
              {f.money(book.data.total, 'VND')}
            </TableCell>
          </TableRow>
        </DataTable>
      )}
      {book.data && book.data.rows.length === 0 && <p className="mt-2 text-sm text-muted-foreground">{t('noRows')}</p>}
    </Card>
  );
}

// S2a-HKD (#2517 slice 2a), the revenue book of a household that pays by a percentage of revenue: S1a split by business line, then the VAT and PIT of each line by the percentages in force. Read from the
// ledger (the total is account 511's movement) and downloaded as Excel. A trade comes from what each entry is built from (a sale document's items); an entry with no item is "chưa phân ngành" and holds the
// tax total back, never guessed. While a row behind the figures is unconfirmed (#2520) every figure that depends on it carries "Số liệu tạm, kế toán chưa xác nhận tỷ lệ" and so does the Excel file; the
// label goes when the rows are confirmed, with no code change. Ludy files nothing.
function S2aBook({ entityId, variant = 'S2a' }: { entityId: string; variant?: 'S2a' | 'S2b' }) {
  const p = variant === 'S2a' ? 's2a' : 's2b';
  const withPit = variant === 'S2a';
  const t = useTranslations('household');
  const f = useFormat();
  const today = vietnamToday();
  const [kind, setKind] = useState<Kind>('month');
  const [month, setMonth] = useState(today.slice(0, 7));
  const [year, setYear] = useState(today.slice(0, 4));
  const [quarter, setQuarter] = useState(String(Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1));
  const period = periodOf(kind, month, quarter, year);
  const valid = /^20\d{2}(-(0[1-9]|1[0-2]|Q[1-4]))?$/.test(period);
  // Per-trade threshold deduction allocation (#6783, Decree 68 Art. 4.3): null uses the automatic optimal default (highest PIT rate first).
  const [deductionDraft, setDeductionDraft] = useState<Record<string, string> | null>(null);
  const badDeduction =
    deductionDraft !== null &&
    Object.values(deductionDraft).some((v) => v.trim() !== '' && !MONEY_INPUT.test(v.trim()));
  const deductionAllocation: HouseholdDeductionAllocation[] | undefined =
    deductionDraft !== null && !badDeduction
      ? Object.entries(deductionDraft)
          .filter(([trade]) => (HOUSEHOLD_TRADES as readonly string[]).includes(trade))
          .map(([trade, value]) => ({ trade: trade as (typeof HOUSEHOLD_TRADES)[number], amount: value.trim() === '' ? '0' : value.trim() }))
      : undefined;
  const s2aQuery = useQuery({
    ...orpc.household.s2a.queryOptions({
      input: { legalEntityId: entityId, period, ...(deductionAllocation !== undefined ? { deductionAllocation } : {}) },
    }),
    enabled: valid && withPit && !badDeduction,
    retry: false,
  });
  const s2bQuery = useQuery({ ...orpc.household.s2b.queryOptions({ input: { legalEntityId: entityId, period } }), enabled: valid && !withPit, retry: false });
  const book = withPit ? s2aQuery : s2bQuery;
  const download = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`/api/export/household-${p}.xlsx?legalEntityId=${encodeURIComponent(entityId)}&period=${encodeURIComponent(period)}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t(withPit ? 's2aFile' : 's2bFile', { period, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  // S2b has no PIT: its lines carry none, so the PIT columns are read only on S2a.
  type BookLine = { trade: string; revenue: string; vatPercent: string; vat: string; pitPercent?: string; pit?: string };
  type BookTotals = { revenue: string; vat: string; pit?: string; tax?: string };
  type BookData = Omit<HouseholdS2a, 'lines' | 'totals'> & {
    lines: BookLine[];
    totals: BookTotals | null;
  };
  const liveData = book.data as unknown as BookData | undefined;
  // Remember the last good book for this period so editing a custom deduction allocation that transiently triggers a 422 keeps the editor and Reset button mounted.
  const [lastBook, setLastBook] = useState<{ period: string; data: BookData } | null>(null);
  useEffect(() => {
    if (liveData !== undefined) setLastBook({ period, data: liveData });
  }, [liveData, period]);
  const data = liveData ?? (deductionDraft !== null && lastBook?.period === period ? lastBook.data : undefined);
  const s2aCustomAllocation = withPit && (deductionDraft !== null || data?.yearToDate.deductionMode === 'custom');
  const tradeName = (trade: string) => (trade === 'unassigned' ? t('unassignedName') : t(`tradeNames.${trade as (typeof HOUSEHOLD_TRADES)[number]}`));
  const provisional = data?.commentary ? (
    <span className="block text-xs text-muted-foreground" data-testid={`household-${p}-provisional`}>
      {t('cnkdProvisional')}
    </span>
  ) : null;
  const provisionalForReader = data?.commentary ? <span className="sr-only">{t('cnkdProvisional')}</span> : null;
  return (
    <Card padding="md" className="mb-6 block" data-testid={`household-${p}`}>
      <h2 className="text-sm font-semibold text-foreground">{t(withPit ? 's2aTitle' : 's2bTitle')}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t(withPit ? 's2aHint' : 's2bHint')}</p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor={`${p}-kind`}>{t('periodKind')}</Label>
          <NativeSelect
            id={`${p}-kind`}
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as Kind);
              setDeductionDraft(null);
            }}
          >
            <NativeSelectOption value="month">{t('kinds.month')}</NativeSelectOption>
            <NativeSelectOption value="quarter">{t('kinds.quarter')}</NativeSelectOption>
            <NativeSelectOption value="year">{t('kinds.year')}</NativeSelectOption>
          </NativeSelect>
        </div>
        {kind === 'month' && (
          <div className="space-y-1">
            <Label htmlFor={`${p}-month`}>{t('kinds.month')}</Label>
            <DateInput
              id={`${p}-month`}
              kind="month"
              className="w-44"
              value={month}
              onChange={(v) => {
                setMonth(v);
                setDeductionDraft(null);
              }}
            />
          </div>
        )}
        {kind !== 'month' && (
          <div className="space-y-1">
            <Label htmlFor={`${p}-year`}>{t('kinds.year')}</Label>
            <Input
              id={`${p}-year`}
              className="w-24"
              inputMode="numeric"
              maxLength={4}
              value={year}
              onChange={(e) => {
                setYear(e.target.value);
                setDeductionDraft(null);
              }}
            />
          </div>
        )}
        {kind === 'quarter' && (
          <div className="space-y-1">
            <Label htmlFor={`${p}-quarter`}>{t('kinds.quarter')}</Label>
            <NativeSelect
              id={`${p}-quarter`}
              value={quarter}
              onChange={(e) => {
                setQuarter(e.target.value);
                setDeductionDraft(null);
              }}
            >
              {['1', '2', '3', '4'].map((q) => (
                <NativeSelectOption key={q} value={q}>{`Q${q}`}</NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <Button variant="outline" loading={download.isPending} disabled={!liveData || badDeduction || s2aCustomAllocation} onClick={() => download.mutate()} data-testid={`household-${p}-download`}>
          {t('download')}
        </Button>
      </div>
      {s2aCustomAllocation && (
        <p className="mb-3 text-xs text-muted-foreground" data-testid="household-s2a-custom-export-note">
          {t('s2aCustomExportNote')}
        </p>
      )}
      {book.isLoading && valid && <CardSkeleton />}
      {book.error && <ErrorText>{errorMessage(book.error)}</ErrorText>}
      {download.error && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      {data && (
        <>
          <CollapsibleAlertBar tone="info" title={t('s2aTitle')} defaultOpen className="mb-3" data-testid={`household-${p}-notice`}>
            <p>{t('s2aNotice')}</p>
          </CollapsibleAlertBar>
          {data.commentary && (
            <Alert className="mb-3" data-testid={`household-${p}-draft`}>
              <AlertDescription>
                {t('s2aDraft')}
                <ul className="mt-1 list-disc pl-5">
                  {data.unconfirmed.map((u) => (
                    <li key={`${u.kind}-${u.key}`}>{u.kind === 'form' ? t('cnkdUnconfirmedForm', { key: u.key, date: f.date(u.effectiveFrom) }) : u.kind === 'threshold' ? t('cnkdUnconfirmedThreshold', { date: f.date(u.effectiveFrom) }) : u.kind === 'reduction' ? t(u.key === 'pit' ? 'cnkdUnconfirmedPitReduction' : 'cnkdUnconfirmedReduction', { date: f.date(u.effectiveFrom) }) : t('cnkdUnconfirmedRate', { trade: tradeName(u.key), date: f.date(u.effectiveFrom) })}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          <DataTable stickyFirstCol numeric={[4]} head={[t('columns.date'), t('columns.reference'), t('columns.description'), t('s2aByLine'), t('columns.amount')]}>
            {data.rows.map((r) => (
              <TableRow key={r.entryId}>
                <TableCell className="text-muted-foreground tabular-nums">{f.date(r.date)}</TableCell>
                <TableCell className="font-mono text-xs">{r.reference ?? ''}</TableCell>
                <TableCell className="text-foreground">
                  {r.description}
                  {r.reversal && (
                    <Badge variant="secondary" className="ml-2">
                      {t('reversal')}
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {r.parts.map((pt) => (
                    <span key={pt.trade} className="block whitespace-nowrap" data-testid={`household-${p}-part-${pt.trade}`}>
                      {tradeName(pt.trade)}: {f.money(pt.amount, 'VND')}
                    </span>
                  ))}
                </TableCell>
                <TableCell className="text-right tabular-nums">{f.money(r.amount, 'VND')}</TableCell>
              </TableRow>
            ))}
            <TableRow>
              <TableCell className="font-medium text-foreground" colSpan={4}>
                {t('total')}
              </TableCell>
              <TableCell className="text-right font-medium tabular-nums" data-testid={`household-${p}-total`}>
                {f.money(data.total, 'VND')}
              </TableCell>
            </TableRow>
          </DataTable>
          {data.rows.length === 0 && <p className="mt-2 text-sm text-muted-foreground">{t('noRows')}</p>}
          <h3 className="mb-1 mt-4 text-sm font-semibold text-foreground">{t(withPit ? 's2aLinesTitle' : 's2bLinesTitle')}</h3>
          <DataTable stickyFirstCol numeric={withPit ? [1, 2, 3, 4, 5] : [1, 2, 3]} head={[t('cnkdColumns.trade'), t('cnkdColumns.revenue'), t('cnkdColumns.vatPercent'), t('cnkdColumns.vat'), ...(withPit ? [t('cnkdColumns.pitPercent'), t('cnkdColumns.pit')] : [])]}>
            {data.lines.map((l) => (
              <TableRow key={l.trade}>
                <TableCell className="text-foreground">
                  {tradeName(l.trade)}
                  {provisional}
                </TableCell>
                <TableCell className="text-right tabular-nums">{f.money(l.revenue, 'VND')}</TableCell>
                <TableCell className="text-right tabular-nums">{l.vatPercent}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {f.money(l.vat, 'VND')}
                  {provisionalForReader}
                </TableCell>
                {withPit && <TableCell className="text-right tabular-nums">{l.pitPercent}</TableCell>}
                {withPit && (
                  <TableCell className="text-right tabular-nums">
                    {f.money(l.pit ?? '0', 'VND')}
                    {provisionalForReader}
                  </TableCell>
                )}
              </TableRow>
            ))}
          </DataTable>
          {data.totals === null ? (
            <Alert className="mt-3" data-testid={`household-${p}-unassigned`}>
              <AlertDescription>{t('s2aUnassigned', { amount: f.money(data.unassignedGross, 'VND') })}</AlertDescription>
            </Alert>
          ) : (
            <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid={`household-${p}-totals`}>
              <dt className="text-subtle-foreground">{t(withPit ? 'cnkdTotalTax' : 's2bTotalVat')}</dt>
              <dd className="text-right font-medium tabular-nums">
                {f.money((withPit ? data.totals.tax : data.totals.vat) ?? '0', 'VND')}
                {provisional}
              </dd>
            </dl>
          )}
          <VatCutNotes cut={data.vatCut} prefix={`household-${p}`} mark={provisional} />
          <YearToDateNotes
            ytd={data.yearToDate}
            prefix={`household-${p}-ytd`}
            mark={provisional}
            withPit={withPit}
            trades={data.lines.map((l) => l.trade)}
            draft={deductionDraft}
            badDraft={badDeduction}
            onChangeDraft={(trade, value) => {
              const base: Record<string, string> = {};
              for (const tr of data.lines.map((l) => l.trade)) {
                base[tr] = deductionDraft?.[tr] ?? data.yearToDate.deductionAllocation.find((a) => a.trade === tr)?.amount ?? '0';
              }
              base[trade] = value;
              setDeductionDraft(base);
            }}
            onResetDraft={() => setDeductionDraft(null)}
          />
        </>
      )}
    </Card>
  );
}

// S2c-HKD (#2517 slice 2b), the revenue and expense detail of a household that pays PIT on income. Read from the ledger (revenue is account 511's movement; each expense line is a journal line on an expense account with
// its document, account and group) and downloaded as Excel. The group comes from the dated account-to-group rows; an account with no row shows as "chưa xếp nhóm" and holds the income back, never a guessed group. While a row behind
// the figures is unconfirmed (#2520) the expense and income figures carry "Số liệu tạm, kế toán chưa xác nhận tỷ lệ" and so does the Excel file; the label goes when the rows are confirmed, with no code change. The PIT is not
// computed. Ludy files nothing.
function S2cBook({ entityId }: { entityId: string }) {
  const t = useTranslations('household');
  const f = useFormat();
  const today = vietnamToday();
  const [kind, setKind] = useState<Kind>('month');
  const [month, setMonth] = useState(today.slice(0, 7));
  const [year, setYear] = useState(today.slice(0, 4));
  const [quarter, setQuarter] = useState(String(Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1));
  const period = periodOf(kind, month, quarter, year);
  const valid = /^20\d{2}(-(0[1-9]|1[0-2]|Q[1-4]))?$/.test(period);
  const book = useQuery({ ...orpc.household.s2c.queryOptions({ input: { legalEntityId: entityId, period } }), enabled: valid, retry: false });
  const download = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`/api/export/household-s2c.xlsx?legalEntityId=${encodeURIComponent(entityId)}&period=${encodeURIComponent(period)}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('s2cFile', { period, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const data = book.data;
  const groupName = (group: string | null) => (group === null ? t('unmappedGroupName') : t(`groupNames.${group as keyof typeof EXPENSE_GROUP_KEYS}`));
  const provisional = data?.commentary ? (
    <span className="block text-xs text-muted-foreground" data-testid="household-s2c-provisional">
      {t('cnkdProvisional')}
    </span>
  ) : null;
  const provisionalForReader = data?.commentary ? <span className="sr-only">{t('cnkdProvisional')}</span> : null;
  return (
    <Card padding="md" className="mb-6 block" data-testid="household-s2c">
      <h2 className="text-sm font-semibold text-foreground">{t('s2cTitle')}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t('s2cHint')}</p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="s2c-kind">{t('periodKind')}</Label>
          <NativeSelect id="s2c-kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            <NativeSelectOption value="month">{t('kinds.month')}</NativeSelectOption>
            <NativeSelectOption value="quarter">{t('kinds.quarter')}</NativeSelectOption>
            <NativeSelectOption value="year">{t('kinds.year')}</NativeSelectOption>
          </NativeSelect>
        </div>
        {kind === 'month' && (
          <div className="space-y-1">
            <Label htmlFor="s2c-month">{t('kinds.month')}</Label>
            <DateInput id="s2c-month" kind="month" className="w-44" value={month} onChange={setMonth} />
          </div>
        )}
        {kind !== 'month' && (
          <div className="space-y-1">
            <Label htmlFor="s2c-year">{t('kinds.year')}</Label>
            <Input id="s2c-year" className="w-24" inputMode="numeric" maxLength={4} value={year} onChange={(e) => setYear(e.target.value)} />
          </div>
        )}
        {kind === 'quarter' && (
          <div className="space-y-1">
            <Label htmlFor="s2c-quarter">{t('kinds.quarter')}</Label>
            <NativeSelect id="s2c-quarter" value={quarter} onChange={(e) => setQuarter(e.target.value)}>
              {['1', '2', '3', '4'].map((q) => (
                <NativeSelectOption key={q} value={q}>{`Q${q}`}</NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <Button variant="outline" loading={download.isPending} disabled={!data} onClick={() => download.mutate()} data-testid="household-s2c-download">
          {t('download')}
        </Button>
      </div>
      {book.isLoading && valid && <CardSkeleton />}
      {book.error && <ErrorText>{errorMessage(book.error)}</ErrorText>}
      {download.error && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      {data && (
        <>
          <CollapsibleAlertBar tone="info" title={t('s2cTitle')} defaultOpen className="mb-3" data-testid="household-s2c-notice">
            <p>{t('s2cNotice')}</p>
          </CollapsibleAlertBar>
          {data.commentary && (
            <Alert className="mb-3" data-testid="household-s2c-draft">
              <AlertDescription>
                {t('s2cDraft')}
                <ul className="mt-1 list-disc pl-5">
                  {data.unconfirmed.map((u) => (
                    <li key={`${u.kind}-${u.key}`}>{u.kind === 'form' ? t('cnkdUnconfirmedForm', { key: u.key, date: f.date(u.effectiveFrom) }) : t('s2cUnconfirmedGroup', { key: u.key, date: f.date(u.effectiveFrom) })}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          <h3 className="mb-1 text-sm font-semibold text-foreground">{t('s2cRevenueTitle')}</h3>
          <DataTable stickyFirstCol numeric={[3]} head={[t('columns.date'), t('columns.reference'), t('columns.description'), t('columns.amount')]}>
            {data.revenueRows.map((r) => (
              <TableRow key={r.entryId}>
                <TableCell className="text-muted-foreground tabular-nums">{f.date(r.date)}</TableCell>
                <TableCell className="font-mono text-xs">{r.reference ?? ''}</TableCell>
                <TableCell className="text-foreground">
                  {r.description}
                  {r.reversal && (
                    <Badge variant="secondary" className="ml-2">
                      {t('reversal')}
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="text-right tabular-nums">{f.money(r.amount, 'VND')}</TableCell>
              </TableRow>
            ))}
            <TableRow>
              <TableCell className="font-medium text-foreground" colSpan={3}>
                {t('total')}
              </TableCell>
              <TableCell className="text-right font-medium tabular-nums" data-testid="household-s2c-revenue-total">
                {f.money(data.revenue, 'VND')}
              </TableCell>
            </TableRow>
          </DataTable>
          {data.revenueRows.length === 0 && <p className="mt-2 text-sm text-muted-foreground">{t('noRows')}</p>}
          <h3 className="mb-1 mt-4 text-sm font-semibold text-foreground">{t('s2cExpenseTitle')}</h3>
          <DataTable stickyFirstCol numeric={[5]} head={[t('columns.date'), t('columns.reference'), t('columns.description'), t('s2cColumns.account'), t('s2cColumns.group'), t('columns.amount')]}>
            {data.expenseRows.map((r) => (
              <TableRow key={`${r.entryId}-${r.lineNo}`}>
                <TableCell className="text-muted-foreground tabular-nums">{f.date(r.date)}</TableCell>
                <TableCell className="font-mono text-xs">{r.reference ?? ''}</TableCell>
                <TableCell className="text-foreground">
                  {r.description}
                  {r.reversal && (
                    <Badge variant="secondary" className="ml-2">
                      {t('reversal')}
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="font-mono text-xs">{r.accountCode}</TableCell>
                <TableCell className="text-xs text-muted-foreground" data-testid={`household-s2c-group-${r.group ?? 'unmapped'}`}>
                  {groupName(r.group)}
                </TableCell>
                <TableCell className="text-right tabular-nums">{f.money(r.amount, 'VND')}</TableCell>
              </TableRow>
            ))}
          </DataTable>
          {data.expenseRows.length === 0 && <p className="mt-2 text-sm text-muted-foreground">{t('s2cNoExpenses')}</p>}
          <h3 className="mb-1 mt-4 text-sm font-semibold text-foreground">{t('s2cGroupsTitle')}</h3>
          <DataTable numeric={[1]} head={[t('s2cColumns.group'), t('columns.amount')]}>
            {data.groups.map((g) => (
              <TableRow key={g.group}>
                <TableCell className="text-foreground">
                  {groupName(g.group)}
                  {provisional}
                </TableCell>
                <TableCell className="text-right tabular-nums" data-testid={`household-s2c-group-total-${g.group}`}>
                  {f.money(g.amount, 'VND')}
                  {provisionalForReader}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
          {data.unmappedGross !== '0' && (
            <Alert className="mt-3" data-testid="household-s2c-unmapped">
              <AlertDescription>{t('s2cUnmapped', { amount: f.money(data.unmappedGross, 'VND') })}</AlertDescription>
            </Alert>
          )}
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="household-s2c-totals">
            <dt className="text-subtle-foreground">{t('s2cExpenseTotal')}</dt>
            <dd className="text-right font-medium tabular-nums" data-testid="household-s2c-expense-total">
              {f.money(data.expenseTotal, 'VND')}
              {provisional}
            </dd>
            <dt className="font-medium text-foreground">{t('s2cIncome')}</dt>
            <dd className="text-right font-medium tabular-nums" data-testid="household-s2c-income">
              {data.income === null ? '' : f.money(data.income, 'VND')}
              {provisional}
            </dd>
          </dl>
        </>
      )}
    </Card>
  );
}

// S2e-HKD (#2517 slice 2e), the cash and bank book of a household that pays PIT on income. Read from the ledger: one section per account of 111 and 112 with the opening balance, each line (cash in, cash out, the
// other account, the running balance) and the closing balance; the total equals the ledger. A negative balance is shown and flagged. While the layout row is unconfirmed (#2520) the figures and the Excel file carry
// "Số liệu tạm, kế toán chưa xác nhận bố cục sổ"; the label goes when the row is confirmed, with no code change. Ludy files nothing.
function S2eBook({ entityId }: { entityId: string }) {
  const t = useTranslations('household');
  const f = useFormat();
  const today = vietnamToday();
  const [kind, setKind] = useState<Kind>('month');
  const [month, setMonth] = useState(today.slice(0, 7));
  const [year, setYear] = useState(today.slice(0, 4));
  const [quarter, setQuarter] = useState(String(Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1));
  const period = periodOf(kind, month, quarter, year);
  const valid = /^20\d{2}(-(0[1-9]|1[0-2]|Q[1-4]))?$/.test(period);
  const book = useQuery({ ...orpc.household.s2e.queryOptions({ input: { legalEntityId: entityId, period } }), enabled: valid, retry: false });
  const download = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`/api/export/household-s2e.xlsx?legalEntityId=${encodeURIComponent(entityId)}&period=${encodeURIComponent(period)}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('s2eFile', { period, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const data = book.data;
  const provisional = data?.commentary ? (
    <span className="block text-xs text-muted-foreground" data-testid="household-s2e-provisional">
      {t('layoutProvisional')}
    </span>
  ) : null;
  return (
    <Card padding="md" className="mb-6 block" data-testid="household-s2e">
      <h2 className="text-sm font-semibold text-foreground">{t('s2eTitle')}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t('s2eHint')}</p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="s2e-kind">{t('periodKind')}</Label>
          <NativeSelect id="s2e-kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            <NativeSelectOption value="month">{t('kinds.month')}</NativeSelectOption>
            <NativeSelectOption value="quarter">{t('kinds.quarter')}</NativeSelectOption>
            <NativeSelectOption value="year">{t('kinds.year')}</NativeSelectOption>
          </NativeSelect>
        </div>
        {kind === 'month' && (
          <div className="space-y-1">
            <Label htmlFor="s2e-month">{t('kinds.month')}</Label>
            <DateInput id="s2e-month" kind="month" className="w-44" value={month} onChange={setMonth} />
          </div>
        )}
        {kind !== 'month' && (
          <div className="space-y-1">
            <Label htmlFor="s2e-year">{t('kinds.year')}</Label>
            <Input id="s2e-year" className="w-24" inputMode="numeric" maxLength={4} value={year} onChange={(e) => setYear(e.target.value)} />
          </div>
        )}
        {kind === 'quarter' && (
          <div className="space-y-1">
            <Label htmlFor="s2e-quarter">{t('kinds.quarter')}</Label>
            <NativeSelect id="s2e-quarter" value={quarter} onChange={(e) => setQuarter(e.target.value)}>
              {['1', '2', '3', '4'].map((q) => (
                <NativeSelectOption key={q} value={q}>{`Q${q}`}</NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <Button variant="outline" loading={download.isPending} disabled={!data} onClick={() => download.mutate()} data-testid="household-s2e-download">
          {t('download')}
        </Button>
      </div>
      {book.isLoading && valid && <CardSkeleton />}
      {book.error && <ErrorText>{errorMessage(book.error)}</ErrorText>}
      {download.error && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      {data && (
        <>
          <CollapsibleAlertBar tone="info" title={t('s2eTitle')} defaultOpen className="mb-3" data-testid="household-s2e-notice">
            <p>{t('s2eNotice')}</p>
          </CollapsibleAlertBar>
          {data.commentary && (
            <Alert className="mb-3" data-testid="household-s2e-draft">
              <AlertDescription>
                {t('s2eDraft')}
                <ul className="mt-1 list-disc pl-5">
                  {data.unconfirmed.map((u) => (
                    <li key={`${u.kind}-${u.key}`}>{t('cnkdUnconfirmedForm', { key: u.key, date: f.date(u.effectiveFrom) })}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          {data.accounts.map((a) => (
            <div key={a.accountCode} className="mb-4" data-testid={`household-s2e-account-${a.accountCode}`}>
              <h3 className="mb-1 text-sm font-semibold text-foreground">
                {t('s2eAccount', { code: a.accountCode })}
                {a.accountName ? ` - ${a.accountName}` : ''}
              </h3>
              <DataTable stickyFirstCol numeric={[4, 5, 6]} head={[t('columns.date'), t('columns.reference'), t('columns.description'), t('s2eColumns.counter'), t('s2eColumns.in'), t('s2eColumns.out'), t('s2eColumns.balance')]}>
                <TableRow>
                  <TableCell className="font-medium text-foreground" colSpan={6}>
                    {t('s2eOpening')}
                  </TableCell>
                  <TableCell className="text-right tabular-nums" data-testid={`household-s2e-opening-${a.accountCode}`}>
                    {f.money(a.opening, 'VND')}
                  </TableCell>
                </TableRow>
                {a.rows.map((r) => (
                  <TableRow key={`${r.entryId}-${r.lineNo}`}>
                    <TableCell className="text-muted-foreground tabular-nums">{f.date(r.date)}</TableCell>
                    <TableCell className="font-mono text-xs">{r.reference ?? ''}</TableCell>
                    <TableCell className="text-foreground">
                      {r.description}
                      {r.reversal && (
                        <Badge variant="secondary" className="ml-2">
                          {t('reversal')}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-xs">{r.counterAccounts.join(', ')}</TableCell>
                    <TableCell className="text-right tabular-nums">{f.money(r.cashIn, 'VND')}</TableCell>
                    <TableCell className="text-right tabular-nums">{f.money(r.cashOut, 'VND')}</TableCell>
                    <TableCell className="text-right tabular-nums">{f.money(r.balance, 'VND')}</TableCell>
                  </TableRow>
                ))}
                <TableRow>
                  <TableCell className="font-medium text-foreground" colSpan={4}>
                    {t('s2eTotals')}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums">{f.money(a.totalIn, 'VND')}</TableCell>
                  <TableCell className="text-right font-medium tabular-nums">{f.money(a.totalOut, 'VND')}</TableCell>
                  <TableCell />
                </TableRow>
                <TableRow>
                  <TableCell className="font-medium text-foreground" colSpan={6}>
                    {t('s2eClosing')}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums" data-testid={`household-s2e-closing-${a.accountCode}`}>
                    {f.money(a.closing, 'VND')}
                    {provisional}
                  </TableCell>
                </TableRow>
              </DataTable>
              {a.negative && (
                <Alert className="mt-2" data-testid={`household-s2e-negative-${a.accountCode}`}>
                  <AlertDescription>{t('s2eNegative')}</AlertDescription>
                </Alert>
              )}
            </div>
          ))}
          {data.accounts.length === 0 && <p className="mt-2 text-sm text-muted-foreground">{t('s2eNoAccounts')}</p>}
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="household-s2e-totals">
            <dt className="text-subtle-foreground">{t('s2eAllAccounts')}: {t('s2eOpening')}</dt>
            <dd className="text-right tabular-nums" data-testid="household-s2e-total-opening">
              {f.money(data.totals.opening, 'VND')}
            </dd>
            <dt className="font-medium text-foreground">{t('s2eAllAccounts')}: {t('s2eClosing')}</dt>
            <dd className="text-right font-medium tabular-nums" data-testid="household-s2e-total-closing">
              {f.money(data.totals.closing, 'VND')}
              {provisional}
            </dd>
          </dl>
        </>
      )}
    </Card>
  );
}

// S2d-HKD (#2517 slice 2d), the goods book of a household that pays PIT on income: per item the quantity and value in, out and on hand for ONE month, read from the stock data of #2513 (the same figures as the Nhập xuất
// tồn report). A month that is not closed says the cost is provisional; while the layout row is unconfirmed (#2520) the figures and the Excel file carry "Số liệu tạm, kế toán chưa xác nhận bố cục sổ". Ludy files nothing.
function S2dBook({ entityId }: { entityId: string }) {
  const t = useTranslations('household');
  const ts = useTranslations('stock');
  const f = useFormat();
  const [month, setMonth] = useState(vietnamToday().slice(0, 7));
  const valid = /^20\d{2}-(0[1-9]|1[0-2])$/.test(month);
  const book = useQuery({ ...orpc.household.s2d.queryOptions({ input: { legalEntityId: entityId, month } }), enabled: valid, retry: false });
  const download = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`/api/export/household-s2d.xlsx?legalEntityId=${encodeURIComponent(entityId)}&month=${encodeURIComponent(month)}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('s2dFile', { month, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const data = book.data;
  const provisional = data?.commentary ? (
    <span className="block text-xs text-muted-foreground" data-testid="household-s2d-provisional">
      {t('layoutProvisional')}
    </span>
  ) : null;
  return (
    <Card padding="md" className="mb-6 block" data-testid="household-s2d">
      <h2 className="text-sm font-semibold text-foreground">{t('s2dTitle')}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t('s2dHint')}</p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="s2d-month">{t('kinds.month')}</Label>
          <DateInput id="s2d-month" kind="month" className="w-44" value={month} onChange={setMonth} />
        </div>
        <Button variant="outline" loading={download.isPending} disabled={!data} onClick={() => download.mutate()} data-testid="household-s2d-download">
          {t('download')}
        </Button>
      </div>
      {book.isLoading && valid && <CardSkeleton />}
      {book.error && <ErrorText>{errorMessage(book.error)}</ErrorText>}
      {download.error && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      {data && (
        <>
          <CollapsibleAlertBar tone="info" title={t('s2dTitle')} defaultOpen className="mb-3" data-testid="household-s2d-notice">
            <p>{t('s2dNotice')}</p>
          </CollapsibleAlertBar>
          {!data.monthClosed && (
            <Alert className="mb-3" data-testid="household-s2d-open">
              <AlertDescription>{t('s2dOpen')}</AlertDescription>
            </Alert>
          )}
          {data.commentary && (
            <Alert className="mb-3" data-testid="household-s2d-draft">
              <AlertDescription>
                {t('s2dDraft')}
                <ul className="mt-1 list-disc pl-5">
                  {data.unconfirmed.map((u) => (
                    <li key={`${u.kind}-${u.key}`}>{t('cnkdUnconfirmedForm', { key: u.key, date: f.date(u.effectiveFrom) })}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          {data.items.map((item) => (
            <div key={item.itemId} className="mb-4" data-testid={`household-s2d-item-${item.code}`}>
              <h3 className="mb-1 text-sm font-semibold text-foreground">{`${item.code} - ${item.name} (${item.unit})`}</h3>
              <DataTable stickyFirstCol numeric={[3, 4, 5, 6]} head={[t('columns.date'), t('columns.reference'), t('columns.description'), t('s2dColumns.in'), t('s2dColumns.out'), t('s2dColumns.valueIn'), t('s2dColumns.balance')]}>
                <TableRow>
                  <TableCell className="font-medium text-foreground" colSpan={2}>
                    {t('s2dOpening')}
                  </TableCell>
                  <TableCell className="text-muted-foreground" colSpan={4}>
                    {t('s2dOpeningValue', { value: f.money(item.openingValue, 'VND') })}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{item.openingQuantity}</TableCell>
                </TableRow>
                {item.rows.map((r) => (
                  <TableRow key={r.moveId}>
                    <TableCell className="text-muted-foreground tabular-nums">{f.date(r.date)}</TableCell>
                    <TableCell className="font-mono text-xs">{r.reference ?? ''}</TableCell>
                    <TableCell className="text-foreground">{ts(`sources.${r.source}`)}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.quantityIn}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.quantityOut}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.valueIn === null ? '' : f.money(r.valueIn, 'VND')}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.balanceQuantity}</TableCell>
                  </TableRow>
                ))}
                <TableRow>
                  <TableCell className="font-medium text-foreground" colSpan={2}>
                    {t('s2dMonthTotals')}
                  </TableCell>
                  <TableCell className="text-muted-foreground" colSpan={4}>
                    {t('s2dTotalsLine', {
                      inQuantity: item.inQuantity,
                      inValue: f.money(item.inValue, 'VND'),
                      outQuantity: item.outQuantity,
                      outValue: f.money(item.outValue, 'VND'),
                      unitCost: item.unitCost === null ? '' : f.money(item.unitCost, 'VND'),
                    })}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums">{item.closingQuantity}</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="font-medium text-foreground" colSpan={6}>
                    {t('s2dClosing')}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums" data-testid={`household-s2d-closing-${item.code}`}>
                    {f.money(item.closingValue, 'VND')}
                    {provisional}
                  </TableCell>
                </TableRow>
              </DataTable>
            </div>
          ))}
          {data.items.length === 0 && <p className="mt-2 text-sm text-muted-foreground">{t('s2dNoItems')}</p>}
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="household-s2d-totals">
            <dt className="text-subtle-foreground">{t('s2dTotalOpening')}</dt>
            <dd className="text-right tabular-nums">{f.money(data.totals.openingValue, 'VND')}</dd>
            <dt className="text-subtle-foreground">{t('s2dTotalIn')}</dt>
            <dd className="text-right tabular-nums">{f.money(data.totals.inValue, 'VND')}</dd>
            <dt className="text-subtle-foreground">{t('s2dTotalOut')}</dt>
            <dd className="text-right tabular-nums">{f.money(data.totals.outValue, 'VND')}</dd>
            <dt className="font-medium text-foreground">{t('s2dTotalClosing')}</dt>
            <dd className="text-right font-medium tabular-nums" data-testid="household-s2d-total-closing">
              {f.money(data.totals.closingValue, 'VND')}
              {provisional}
            </dd>
          </dl>
        </>
      )}
    </Card>
  );
}

// The keys of the expense groups' names, typed from the contract's list.
const EXPENSE_GROUP_KEYS = Object.fromEntries(HOUSEHOLD_EXPENSE_GROUPS.map((g) => [g, true])) as Record<(typeof HOUSEHOLD_EXPENSE_GROUPS)[number], true>;

const MONEY_INPUT = /^\d{1,16}(\.\d{1,4})?$/;
// A decimal string that is zero (the amounts are strings, never numbers).
const isZeroAmount = (value: string) => /^-?0+(\.0+)?$/.test(value);

// The yearly PIT finalization worksheet 02/CNKD-TNCN-QTT (#5285) of a household on the income method: the year's revenue and costs from the ledger and the rate of the revenue band, plus three amounts the
// household types for the ask only (the tax the platforms withheld [14], the tax prepaid in the year [15] and the revenue of platforms with no payment function [09c]: whole dong, never stored). A worksheet,
// never filed by Ludy: what the figures cannot know is held or said (holds, notes), and the 30% PIT cut, which the form has no line for, is shown before and after.
const WHOLE_DONG = /^\d{1,16}$/;
const isBadDong = (value: string) => value !== '' && !WHOLE_DONG.test(value);
// The lines whose figures depend on a rule (the rate, a cost group, the form) that may still wait for the accountant.
const QTT_RULE_LINES = new Set(['10', '10a', '10b', '10c', '10d', '10đ', '10e', '11', '12', '13', '17', '18', '19', '20']);
function QttReturn({ entityId, canEdit }: { entityId: string; canEdit: boolean }) {
  const t = useTranslations('household');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const [year, setYear] = useState(vietnamToday().slice(0, 4));
  const [withheldText, setWithheldText] = useState('');
  const [prepaidText, setPrepaidText] = useState('');
  const [noPaymentText, setNoPaymentText] = useState('');
  const [notesByLine, setNotesByLine] = useState<Record<string, string>>({});
  const withheld = withheldText.trim();
  const prepaid = prepaidText.trim();
  const noPayment = noPaymentText.trim();
  const valid = /^20\d{2}$/.test(year) && Number(year) >= 2026;
  const bad = isBadDong(withheld) || isBadDong(prepaid) || isBadDong(noPayment);
  // What the screen asks for, and what the file is built from: the same input, so the file is the worksheet as the screen shows it. The typed amounts go to the server in the body of a POST, never in a URL (#5324).
  const explainInput = useMemo(
    () => ({
      legalEntityId: entityId,
      year: Number(year),
      ...(withheld !== '' && !isBadDong(withheld) ? { withheld } : {}),
      ...(prepaid !== '' && !isBadDong(prepaid) ? { prepaid } : {}),
      ...(noPayment !== '' && !isBadDong(noPayment) ? { noPaymentRevenue: noPayment } : {}),
    }),
    [entityId, year, withheld, prepaid, noPayment],
  );
  const worksheetInput = explainInput;
  const sheet = useQuery({
    ...orpc.household.qtt.queryOptions({
      input: worksheetInput,
    }),
    enabled: valid && !bad,
    retry: false,
  });
  // A figure typed wrongly never leaves the last good answer on the screen: the figures would leave that amount out.
  const data = bad ? undefined : sheet.data;
  // Debounce typing in the entered amount fields so rapid keystrokes do not burn the AI budget before asking for the plain-words explanation (#5293).
  const [debouncedExplain, setDebouncedExplain] = useState(explainInput);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedExplain(explainInput), 600);
    return () => clearTimeout(timer);
  }, [explainInput]);
  const explain = useQuery({
    ...orpc.household.qttExplain.queryOptions({ input: { ...debouncedExplain, lang } }),
    enabled: valid && !bad && data !== undefined && debouncedExplain === explainInput,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  // The file is the worksheet as the screen shows it (the same typed amounts); a held worksheet has no file, and the server refuses it too.
  const download = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(...worksheetRequest('/api/export/household-qtt.xlsx', worksheetInput));
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('qttFile', { year, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const overrideExpense = useMutation({
    mutationFn: (vars: { entryId: string; lineNo: number; decision: HouseholdQttExpenseDecision; note: string | null }) =>
      client.household.qttExpenseOverride({
        legalEntityId: entityId,
        year: Number(year),
        entryId: vars.entryId,
        lineNo: vars.lineNo,
        decision: vars.decision,
        note: vars.note,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.household.qtt.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.household.qttExplain.key() });
    },
  });
  const provisional = (code: string, amount: string | null) =>
    data?.commentary && amount !== null && QTT_RULE_LINES.has(code) ? (
      <span className="block text-xs text-muted-foreground" data-testid="household-qtt-provisional">
        {t('cnkdProvisional')}
      </span>
    ) : null;
  const field = (id: string, label: string, value: string, set: (next: string) => void) => (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} className="w-56" inputMode="numeric" value={value} onChange={(e) => set(e.target.value)} aria-invalid={isBadDong(value.trim())} aria-describedby={isBadDong(value.trim()) ? 'qtt-amounts-error' : undefined} />
    </div>
  );
  const reduction = data?.reduction ?? null;
  return (
    <Card padding="md" className="mb-6 block" data-testid="household-qtt">
      <div className="flex items-center gap-1.5">
        <h2 className="text-sm font-semibold text-foreground">{t('qttTitle')}</h2>
        <InfoPopover label={t('qttTitle')} side="bottom" align="start">
          {t('qttHintInfo')}
        </InfoPopover>
      </div>
      <p className="mb-3 text-sm text-muted-foreground">{t('qttHint')}</p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="qtt-year">{t('kinds.year')}</Label>
          <Input id="qtt-year" className="w-24" inputMode="numeric" maxLength={4} value={year} onChange={(e) => setYear(e.target.value)} aria-invalid={!valid} />
        </div>
        <Button variant="outline" loading={download.isPending} disabled={!valid || !data || data.holds.length > 0 || bad} onClick={() => download.mutate()} data-testid="household-qtt-download">
          {t('download')}
        </Button>
      </div>
      {download.error && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      <fieldset className="mb-3" data-testid="household-qtt-entered">
        <legend className="mb-1 text-xs text-subtle-foreground">{t('qttEntered')}</legend>
        <p className="mb-2 text-xs text-muted-foreground">{t('qttEnteredHint')}</p>
        {bad && (
          <p id="qtt-amounts-error" className="mb-2 text-xs text-destructive" role="alert" data-testid="household-qtt-invalid">
            {t('qttInvalid')}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          {field('qtt-withheld', t('qttWithheld'), withheldText, setWithheldText)}
          {field('qtt-prepaid', t('qttPrepaid'), prepaidText, setPrepaidText)}
          {field('qtt-no-payment', t('qttNoPayment'), noPaymentText, setNoPaymentText)}
        </div>
      </fieldset>
      {sheet.isLoading && valid && !bad && (
        <div aria-busy="true">
          <CardSkeleton />
        </div>
      )}
      {sheet.error && !bad && <ErrorText>{errorMessage(sheet.error)}</ErrorText>}
      {data && (
        <>
          <CollapsibleAlertBar tone="info" title={t('qttTitle')} defaultOpen className="mb-3" data-testid="household-qtt-notice">
            <p>{t('cnkdNotice')}</p>
          </CollapsibleAlertBar>
          {data.commentary && (
            <Alert className="mb-3" data-testid="household-qtt-draft">
              <AlertDescription>
                {t('qttDraft')}
                <ul className="mt-1 list-disc pl-5">
                  {data.unconfirmed.map((u) => (
                    <li key={`${u.kind}-${u.key}`}>
                      {u.kind === 'form'
                        ? t('cnkdUnconfirmedForm', { key: u.key, date: f.date(u.effectiveFrom) })
                        : u.kind === 'threshold'
                          ? t('cnkdUnconfirmedThreshold', { date: f.date(u.effectiveFrom) })
                          : u.kind === 'reduction'
                            ? t('cnkdUnconfirmedPitReduction', { date: f.date(u.effectiveFrom) })
                            : u.kind === 'rate'
                              ? t('qttUnconfirmedRate', { key: u.key, date: f.date(u.effectiveFrom) })
                              : t('s2cUnconfirmedGroup', { key: u.key, date: f.date(u.effectiveFrom) })}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          {data.holds.map((hold) => (
            <Alert key={hold} className="mb-3" data-testid={`household-qtt-hold-${hold}`}>
              <AlertDescription>{t(`qttHolds.${hold}`, { amount: hold === 'unmapped_costs' ? f.money(data.unmappedCosts, 'VND') : f.money(data.threshold, 'VND') })}</AlertDescription>
            </Alert>
          ))}
          <p className="mb-2 text-sm text-muted-foreground">{t('qttPeriod', { year: String(data.period.year), from: f.date(data.period.from), to: f.date(data.period.to) })}</p>
          <DataTable stickyFirstCol numeric={[2]} head={[t('qttColumns.code'), t('qttColumns.label'), t('qttColumns.amount')]}>
            {data.lines.map((l) => (
              <TableRow key={l.code} data-testid={`household-qtt-line-${l.code}`}>
                <TableCell className="whitespace-nowrap text-foreground">{`[${l.code}]`}</TableCell>
                <TableCell className="text-foreground">{l.label}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {l.amount === null ? t('qttHeld') : l.code === '12' ? `${l.amount}%` : f.money(l.amount, 'VND')}
                  {provisional(l.code, l.amount)}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
          {data.rate && <p className="mt-2 text-sm text-muted-foreground">{t('qttRate', { percent: data.rate.percent, over: f.money(data.rate.revenueOver, 'VND') })}</p>}
          {data.flaggedExpenses.length > 0 && (
            <section className="mt-4" data-testid="household-qtt-flagged-expenses">
              <div className="flex items-center gap-1.5">
                <h3 className="text-sm font-semibold text-foreground">{t('qttExpenses.title')}</h3>
                <InfoPopover label={t('qttExpenses.title')} side="bottom" align="start">
                  {t('qttExpenses.hintInfo')}
                </InfoPopover>
              </div>
              <p className="mb-2 text-xs text-muted-foreground">{t('qttExpenses.hint')}</p>
              <p className="mb-2 text-xs font-medium text-foreground" data-testid="household-qtt-excluded-summary">
                {t('qttExpenses.excludedSummary', {
                  total: f.money(data.excludedExpensesTotal, 'VND'),
                  count: String(data.flaggedExpenses.filter((item) => item.status !== 'overridden_deductible').length),
                })}
              </p>
              <div className="mb-3 rounded-md bg-muted/50 p-3 text-xs text-foreground" role="note" data-testid="household-qtt-expenses-coworker-note">
                {t('qttExpenses.coworkerNote')}
              </div>
              {overrideExpense.error && <ErrorText>{errorMessage(overrideExpense.error)}</ErrorText>}
              <DataTable
                numeric={[3]}
                head={
                  canEdit
                    ? [
                        t('qttExpenses.columns.date'),
                        t('qttExpenses.columns.account'),
                        t('qttExpenses.columns.description'),
                        t('qttExpenses.columns.amount'),
                        t('qttExpenses.columns.reason'),
                        t('qttExpenses.columns.status'),
                        t('qttExpenses.columns.action'),
                      ]
                    : [
                        t('qttExpenses.columns.date'),
                        t('qttExpenses.columns.account'),
                        t('qttExpenses.columns.description'),
                        t('qttExpenses.columns.amount'),
                        t('qttExpenses.columns.reason'),
                        t('qttExpenses.columns.status'),
                      ]
                }
              >
                {data.flaggedExpenses.map((item) => {
                  const key = `${item.entryId}:${item.lineNo}`;
                  const noteValue = notesByLine[key] ?? item.note ?? '';
                  return (
                    <TableRow key={key} data-testid={`household-qtt-flagged-${item.entryId}-${item.lineNo}`}>
                      <TableCell className="whitespace-nowrap text-foreground">{f.date(item.date)}</TableCell>
                      <TableCell className="whitespace-nowrap font-mono text-xs text-foreground">{item.accountCode}</TableCell>
                      <TableCell className="text-foreground">
                        <div>{item.description}</div>
                        {item.reference && <div className="text-xs text-muted-foreground">{item.reference}</div>}
                        {item.note && <div className="text-xs text-muted-foreground">{item.note}</div>}
                      </TableCell>
                      <TableCell className="text-right tabular-nums text-foreground">{f.money(item.amount, 'VND')}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {item.reasons.map((r) => (
                            <Badge key={r} variant="secondary" data-testid={`household-qtt-reason-${r}`}>
                              {t(`qttExpenses.reasons.${r}`)}
                            </Badge>
                          ))}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant={item.status === 'overridden_deductible' ? 'outline' : 'secondary'} data-testid={`household-qtt-status-${item.status}`}>
                          {t(`qttExpenses.statuses.${item.status}`)}
                        </Badge>
                      </TableCell>
                      {canEdit && (
                        <TableCell>
                          <div className="flex flex-col gap-2">
                            <Input
                              className="min-h-11 w-44 text-xs"
                              aria-label={t('qttExpenses.noteLabel')}
                              placeholder={t('qttExpenses.notePlaceholder')}
                              maxLength={500}
                              value={noteValue}
                              onChange={(e) => setNotesByLine((prev) => ({ ...prev, [key]: e.target.value }))}
                            />
                            <div className="flex flex-wrap gap-2">
                              <Button
                                type="button"
                                variant="outline"
                                className="min-h-11"
                                disabled={overrideExpense.isPending || item.status === 'confirmed_excluded'}
                                onClick={() =>
                                  overrideExpense.mutate({
                                    entryId: item.entryId,
                                    lineNo: item.lineNo,
                                    decision: 'confirm_exclude',
                                    note: noteValue.trim() || null,
                                  })
                                }
                                data-testid={`household-qtt-confirm-${item.entryId}-${item.lineNo}`}
                              >
                                {t('qttExpenses.confirmExclude')}
                              </Button>
                              <Button
                                type="button"
                                variant="secondary"
                                className="min-h-11"
                                disabled={overrideExpense.isPending || item.status === 'overridden_deductible'}
                                onClick={() =>
                                  overrideExpense.mutate({
                                    entryId: item.entryId,
                                    lineNo: item.lineNo,
                                    decision: 'override_deductible',
                                    note: noteValue.trim() || null,
                                  })
                                }
                                data-testid={`household-qtt-override-${item.entryId}-${item.lineNo}`}
                              >
                                {t('qttExpenses.overrideDeductible')}
                              </Button>
                            </div>
                          </div>
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })}
              </DataTable>
            </section>
          )}
          {reduction && (
            <section className="mt-4" data-testid="household-qtt-cut">
              <h3 className="text-sm font-semibold text-foreground">{t('qttCutTitle', { percent: reduction.percent })}</h3>
              <p className="mb-2 text-xs text-muted-foreground">{t('qttCutHint')}</p>
              {!reduction.applies && <p className="mb-2 text-sm text-foreground">{t('qttCutNotApplies', { ceiling: reduction.ceiling === null ? '' : f.money(reduction.ceiling, 'VND') })}</p>}
              <DataTable numeric={[1, 2]} head={[t('qttCutColumns.item'), t('qttCutColumns.before'), t('qttCutColumns.after')]}>
                {(['tax', 'cut', 'payable', 'exempt', 'due', 'overpaid'] as const).map((row) => (
                  <TableRow key={row} data-testid={`household-qtt-cut-${row}`}>
                    <TableCell className="text-foreground">{t(`qttCutRows.${row}`)}</TableCell>
                    <TableCell className="text-right tabular-nums">{f.money(row === 'cut' ? '0' : reduction.before[row], 'VND')}</TableCell>
                    <TableCell className="text-right tabular-nums">{f.money(row === 'cut' ? reduction.cut : reduction.after[row], 'VND')}</TableCell>
                  </TableRow>
                ))}
              </DataTable>
            </section>
          )}
          <ul className="mt-3 list-disc pl-5 text-xs text-muted-foreground" data-testid="household-qtt-notes">
            {data.notes
              .filter((note) => !(note === 'reduction_not_in_form' && reduction))
              .map((note) => (
                <li key={note}>{t(`qttNotes.${note}`)}</li>
              ))}
          </ul>
          <div aria-busy={explain.isFetching ? 'true' : undefined}>
            {debouncedExplain === explainInput && explain.data?.ai === 'used' && explain.data.text && (
              <section className="mt-4 rounded-md bg-muted/50 p-3" role="note" aria-labelledby="qtt-explain-title" data-testid="household-qtt-explanation">
                <h3 id="qtt-explain-title" className="text-xs font-medium text-muted-foreground">
                  {t('qttExplain.title')}
                </h3>
                <p className="mt-1 text-sm text-foreground" data-testid="household-qtt-explanation-text">
                  {explain.data.text}
                </p>
                <p className="mt-2 text-xs text-subtle-foreground">{t('qttExplain.hint')}</p>
              </section>
            )}
          </div>
        </>
      )}
    </Card>
  );
}

// The quarterly worksheet 01/CNKD (#2518): a household with one trade has all revenue on it; with several it types the split, which the screen keeps for the ask only and the server never stores.
// While a row behind the figures is unconfirmed (#2520) every figure that depends on it carries "Số liệu tạm, kế toán chưa xác nhận tỷ lệ" and the Excel file says the same; the label goes when the rows are
// confirmed, with no code change. Totals wait for every dong of revenue to have a trade.
export function CnkdReturn({ entityId, trades, income = false, initialCadence = 'quarter' }: { entityId: string; trades: readonly string[]; income?: boolean; initialCadence?: 'quarter' | 'month' }) {
  const t = useTranslations('household');
  const f = useFormat();
  const today = vietnamToday();
  // Default cadence stays quarterly opening on the last ended quarter (#6872); switching to monthly (#6875) opens on the last ended month.
  const [cadence, setCadence] = useState<'quarter' | 'month'>(initialCadence);
  const [year, setYear] = useState(() => String(initialCadence === 'month' ? cnkdDefaultMonth(today).year : cnkdDefaultPeriod(today).year));
  const [quarter, setQuarter] = useState<1 | 2 | 3 | 4>(() => cnkdDefaultPeriod(today).quarter);
  const [month, setMonth] = useState<number>(() => cnkdDefaultMonth(today).month);
  const [split, setSplit] = useState<Record<string, string>>({});
  const [splitBefore, setSplitBefore] = useState<Record<string, string>>({});
  const [deductionDraft, setDeductionDraft] = useState<Record<string, string> | null>(null);
  // The drafts belong to the period they were typed for: another year, quarter, month or cadence starts from empty.
  const resetDrafts = () => {
    setSplit({});
    setSplitBefore({});
    setDeductionDraft(null);
  };
  const changePeriod = (nextYear: string, nextQuarter: 1 | 2 | 3 | 4) => {
    setYear(nextYear);
    setQuarter(nextQuarter);
    resetDrafts();
  };
  const changeMonthPeriod = (nextYear: string, nextMonth: number) => {
    setYear(nextYear);
    setMonth(nextMonth);
    resetDrafts();
  };
  const changeCadence = (nextCadence: 'quarter' | 'month') => {
    if (nextCadence === cadence) return;
    setCadence(nextCadence);
    if (nextCadence === 'month') {
      const def = cnkdDefaultMonth(today);
      setYear(String(def.year));
      setMonth(def.month);
    } else {
      const def = cnkdDefaultPeriod(today);
      setYear(String(def.year));
      setQuarter(def.quarter);
    }
    resetDrafts();
  };
  // The ledger's revenue before the period, remembered for the period so the fields to split it stay mounted while the sheet recalculates or refuses a split.
  const [seenBefore, setSeenBefore] = useState<{ key: string; amount: string } | null>(null);
  const periodKey = cadence === 'month' ? `${year}-M${month}` : `${year}-Q${quarter}`;
  const periodSlug = cadence === 'month' ? `${year}-${String(month).padStart(2, '0')}` : `${year}-Q${quarter}`;
  const valid = /^20\d{2}$/.test(year) && Number(year) >= 2026;
  const parts = trades.length > 1 ? trades.filter((x) => MONEY_INPUT.test((split[x] ?? '').trim())).map((x) => ({ trade: x, revenue: (split[x] ?? '').trim() })) : [];
  const badSplit = trades.length > 1 && trades.some((x) => (split[x] ?? '').trim() !== '' && !MONEY_INPUT.test((split[x] ?? '').trim()));
  // The year's revenue before the period is split by trade only when the household has several trades and the period is not the first of the year.
  const askBefore = trades.length > 1 && (cadence === 'month' ? month > 1 : quarter > 1);
  const partsBefore = askBefore ? trades.filter((x) => MONEY_INPUT.test((splitBefore[x] ?? '').trim())).map((x) => ({ trade: x, revenue: (splitBefore[x] ?? '').trim() })) : [];
  const badBefore = askBefore && trades.some((x) => (splitBefore[x] ?? '').trim() !== '' && !MONEY_INPUT.test((splitBefore[x] ?? '').trim()));
  const badDeduction =
    deductionDraft !== null &&
    trades.some((x) => (deductionDraft[x] ?? '').trim() !== '' && !MONEY_INPUT.test((deductionDraft[x] ?? '').trim()));
  const deductionAllocation: HouseholdDeductionAllocation[] | undefined =
    deductionDraft !== null && !badDeduction
      ? trades.map((x) => ({ trade: x as (typeof HOUSEHOLD_TRADES)[number], amount: (deductionDraft[x] ?? '').trim() === '' ? '0' : (deductionDraft[x] ?? '').trim() }))
      : undefined;
  type TradeRevenue = Array<{ trade: (typeof HOUSEHOLD_TRADES)[number]; revenue: string }>;
  // What the screen asks for, and what the file is built from: the same input, so the file is the worksheet as the screen shows it. The split by trade and the yearly rule's inputs go to the server in the body of a POST, never in a URL (#5324).
  const worksheetInput = {
    legalEntityId: entityId,
    year: Number(year),
    ...(cadence === 'month' ? { month } : { quarter }),
    ...(parts.length > 0 ? { split: parts as TradeRevenue } : {}),
    ...(partsBefore.length > 0 ? { splitBefore: partsBefore as TradeRevenue } : {}),
    ...(deductionAllocation !== undefined ? { deductionAllocation } : {}),
  };
  const sheet = useQuery({
    ...orpc.household.cnkd.queryOptions({
      input: worksheetInput,
    }),
    enabled: valid && !badDeduction,
    retry: false,
  });
  const download = useMutation({
    mutationFn: async () => {
      // The yearly rule's inputs travel with the file, as with the screen: the split before the period and the trade that takes the threshold deduction.
      const response = await apiFetch(...worksheetRequest('/api/export/household-cnkd.xlsx', worksheetInput));
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('cnkdFile', { period: periodSlug, org: getCurrentOrg() ?? 'org' });
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const liveData = sheet.data;
  // Remember the last good worksheet for this period so editing a custom deduction allocation that transiently triggers a 422 keeps the editor and Reset button mounted.
  const [lastSheet, setLastSheet] = useState<{ key: string; data: NonNullable<typeof liveData> } | null>(null);
  useEffect(() => {
    if (liveData !== undefined) setLastSheet({ key: periodKey, data: liveData });
  }, [liveData, periodKey]);
  const data = liveData ?? (deductionDraft !== null && lastSheet?.key === periodKey ? lastSheet.data : undefined);
  // The sheet decides, not today's profile: a period before a change of method is the other method's sheet. Only while it loads is the profile's method used (first paint); when it failed, no method is assumed and the error says why.
  const held = data ? data.pitHeld === true : sheet.isLoading && income;
  const isMonthlySheet = data ? data.period.month !== undefined : cadence === 'month';
  // A period that has not ended shows running figures as a preview: the file is refused for it by the server (#3217, #6875), so the button waits too and the note says from which day.
  const periodOpen = data !== undefined && cnkdQuarterOpen(data.period.to, today);
  const dataBefore = data?.yearToDate.revenueBefore;
  useEffect(() => {
    if (dataBefore !== undefined) setSeenBefore({ key: periodKey, amount: dataBefore });
  }, [dataBefore, periodKey]);
  const beforeAmount = seenBefore && seenBefore.key === periodKey ? seenBefore.amount : (dataBefore ?? null);
  // The label under a figure that depends on the rows still waiting for the accountant; nothing once they are confirmed.
  const provisional = data?.commentary ? (
    <span className="block text-xs text-muted-foreground" data-testid="household-cnkd-provisional">
      {t('cnkdProvisional')}
    </span>
  ) : null;
  // The same words for a screen reader, in the VAT and PIT cells, so a person who reaches the amount directly hears them (the visible label is once per row, in the trade cell).
  const provisionalForReader = data?.commentary ? <span className="sr-only">{t('cnkdProvisional')}</span> : null;
  return (
    <Card padding="md" className="mb-6 block" data-testid="household-cnkd">
      <h2 className="text-sm font-semibold text-foreground">{t(cadence === 'month' ? 'cnkdMonthlyTitle' : 'cnkdTitle')}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t(held ? 'cnkdIncomeHint' : 'cnkdHint')}</p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <span className="block text-xs font-medium text-foreground" id="cnkd-cadence-label">
            {t('cnkdCadenceLabel')}
          </span>
          <div className="inline-flex rounded-md border border-border p-0.5" role="group" aria-labelledby="cnkd-cadence-label" data-testid="household-cnkd-cadence">
            <Button
              type="button"
              size="sm"
              variant={cadence === 'quarter' ? 'default' : 'ghost'}
              className="min-h-11 px-3"
              aria-pressed={cadence === 'quarter'}
              onClick={() => changeCadence('quarter')}
              data-testid="household-cnkd-cadence-quarter"
            >
              {t('cnkdCadenceQuarter')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={cadence === 'month' ? 'default' : 'ghost'}
              className="min-h-11 px-3"
              aria-pressed={cadence === 'month'}
              onClick={() => changeCadence('month')}
              data-testid="household-cnkd-cadence-month"
            >
              {t('cnkdCadenceMonth')}
            </Button>
          </div>
        </div>
        <div className="space-y-1">
          <Label htmlFor="cnkd-year">{t('kinds.year')}</Label>
          <Input
            id="cnkd-year"
            className="min-h-11 w-24"
            inputMode="numeric"
            maxLength={4}
            value={year}
            onChange={(e) => (cadence === 'month' ? changeMonthPeriod(e.target.value, month) : changePeriod(e.target.value, quarter))}
          />
        </div>
        {cadence === 'month' ? (
          <div className="space-y-1">
            <Label htmlFor="cnkd-month">{t('kinds.month')}</Label>
            <NativeSelect id="cnkd-month" className="min-h-11" value={String(month)} onChange={(e) => changeMonthPeriod(year, Number(e.target.value))} data-testid="household-cnkd-month">
              {HOUSEHOLD_CNKD_MONTHS.map((m) => (
                <NativeSelectOption key={m} value={String(m)}>
                  {t('cnkdMonthOption', { month: String(m) })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        ) : (
          <div className="space-y-1">
            <Label htmlFor="cnkd-quarter">{t('kinds.quarter')}</Label>
            <NativeSelect id="cnkd-quarter" className="min-h-11" value={String(quarter)} onChange={(e) => changePeriod(year, Number(e.target.value) as 1 | 2 | 3 | 4)}>
              {['1', '2', '3', '4'].map((q) => (
                <NativeSelectOption key={q} value={q}>{`Q${q}`}</NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <Button
          variant="outline"
          className="min-h-11"
          loading={download.isPending}
          disabled={held || !liveData || liveData.totals === null || badDeduction || periodOpen}
          aria-describedby={periodOpen ? 'household-cnkd-open-note' : undefined}
          onClick={() => download.mutate()}
          data-testid="household-cnkd-download"
        >
          {t('download')}
        </Button>
      </div>
      {trades.length > 1 && (
        <fieldset className="mb-3" data-testid="household-cnkd-split">
          <legend className="mb-1 text-xs text-subtle-foreground">{t('splitTitle')}</legend>
          <p className="mb-2 text-xs text-muted-foreground">{t(cadence === 'month' ? 'splitHintMonthly' : 'splitHint')}</p>
          {badSplit && (
            <p className="mb-2 text-xs text-destructive" role="alert" data-testid="household-cnkd-split-invalid">
              {t('splitInvalid')}
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            {trades.map((x) => (
              <div key={x} className="space-y-1">
                <Label htmlFor={`cnkd-split-${x}`}>{t(`tradeNames.${x as (typeof HOUSEHOLD_TRADES)[number]}`)}</Label>
                <Input id={`cnkd-split-${x}`} className="w-40" inputMode="decimal" value={split[x] ?? ''} onChange={(e) => setSplit({ ...split, [x]: e.target.value })} />
              </div>
            ))}
          </div>
        </fieldset>
      )}
      {askBefore && beforeAmount !== null && !/^0+(\.0+)?$/.test(beforeAmount) && (
        <fieldset className="mb-3" data-testid="household-cnkd-split-before">
          <legend className="mb-1 text-xs text-subtle-foreground">{t(cadence === 'month' ? 'splitBeforeTitleMonthly' : 'splitBeforeTitle')}</legend>
          <p className="mb-2 text-xs text-muted-foreground">{t(cadence === 'month' ? 'splitBeforeHintMonthly' : 'splitBeforeHint', { amount: f.money(beforeAmount, 'VND') })}</p>
          {badBefore && (
            <p className="mb-2 text-xs text-destructive" role="alert" data-testid="household-cnkd-split-before-invalid">
              {t('splitInvalid')}
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            {trades.map((x) => (
              <div key={x} className="space-y-1">
                <Label htmlFor={`cnkd-split-before-${x}`}>{t(`tradeNames.${x as (typeof HOUSEHOLD_TRADES)[number]}`)}</Label>
                <Input id={`cnkd-split-before-${x}`} className="w-40" inputMode="decimal" value={splitBefore[x] ?? ''} onChange={(e) => setSplitBefore({ ...splitBefore, [x]: e.target.value })} />
              </div>
            ))}
          </div>
        </fieldset>
      )}
      {sheet.isLoading && valid && <CardSkeleton />}
      {sheet.error && <ErrorText>{errorMessage(sheet.error)}</ErrorText>}
      {download.error && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      {data && (
        <>
          {periodOpen && (
            <Alert role="note" className="mb-3" id="household-cnkd-open-note" data-testid="household-cnkd-open">
              <AlertDescription>{t(isMonthlySheet ? 'cnkdMonthOpen' : 'cnkdQuarterOpen', { date: f.date(cnkdAvailableFrom(data.period.to)) })}</AlertDescription>
            </Alert>
          )}
          <CollapsibleAlertBar tone="info" title={t('cnkdTitle')} defaultOpen className="mb-3" data-testid="household-cnkd-notice">
            <p>{t('cnkdNotice')}</p>
          </CollapsibleAlertBar>
          {data.commentary && (
            <Alert className="mb-3" data-testid="household-cnkd-draft">
              <AlertDescription>
                {t('cnkdDraft')}
                <ul className="mt-1 list-disc pl-5">
                  {data.unconfirmed.map((u) => (
                    <li key={`${u.kind}-${u.key}`}>{u.kind === 'form' ? t('cnkdUnconfirmedForm', { key: u.key, date: f.date(u.effectiveFrom) }) : u.kind === 'threshold' ? t('cnkdUnconfirmedThreshold', { date: f.date(u.effectiveFrom) }) : u.kind === 'reduction' ? t(u.key === 'pit' ? 'cnkdUnconfirmedPitReduction' : 'cnkdUnconfirmedReduction', { date: f.date(u.effectiveFrom) }) : u.kind === 'rule' ? t('cnkdUnconfirmedRule') : t('cnkdUnconfirmedRate', { trade: t(`tradeNames.${u.key as (typeof HOUSEHOLD_TRADES)[number]}`), date: f.date(u.effectiveFrom) })}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          {data.pitHeld && (
            <Alert className="mb-3" data-testid="household-cnkd-pit-held">
              <AlertDescription>{t(isMonthlySheet ? 'cnkdPitHeldMonthly' : 'cnkdPitHeld')}</AlertDescription>
            </Alert>
          )}
          <p className="mb-2 text-sm text-muted-foreground">{t('cnkdPeriod', { from: f.date(data.period.from), to: f.date(data.period.to), revenue: f.money(data.revenue, 'VND') })}</p>
          {data.period.dueDate && (
            <p className="mb-2 text-sm text-muted-foreground" data-testid="household-cnkd-due-date">
              {t(isMonthlySheet ? 'cnkdMonthlyDueDate' : 'cnkdQuarterlyDueDate', { date: f.date(data.period.dueDate) })}
            </p>
          )}
          <DataTable
            stickyFirstCol
            numeric={held ? [1, 2, 3] : [1, 2, 3, 4, 5]}
            head={[t('cnkdColumns.trade'), t('cnkdColumns.revenue'), t('cnkdColumns.vatPercent'), t('cnkdColumns.vat'), ...(held ? [] : [t('cnkdColumns.pitPercent'), t('cnkdColumns.pit')])]}
          >
            {data.lines.map((l) => (
              <TableRow key={l.trade}>
                <TableCell className="text-foreground">
                  {t(`tradeNames.${l.trade}`)}
                  {provisional}
                </TableCell>
                <TableCell className="text-right tabular-nums">{f.money(l.revenue, 'VND')}</TableCell>
                <TableCell className="text-right tabular-nums">{l.vatPercent}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {f.money(l.vat, 'VND')}
                  {provisionalForReader}
                </TableCell>
                {!held && <TableCell className="text-right tabular-nums">{l.pitPercent}</TableCell>}
                {!held && (
                  <TableCell className="text-right tabular-nums">
                    {f.money(l.pit, 'VND')}
                    {provisionalForReader}
                  </TableCell>
                )}
              </TableRow>
            ))}
          </DataTable>
          {data.totals === null ? (
            <Alert className="mt-3" data-testid="household-cnkd-unassigned">
              <AlertDescription>{t('cnkdUnassigned', { amount: f.money(data.unassigned, 'VND') })}</AlertDescription>
            </Alert>
          ) : (
            <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="household-cnkd-totals">
              <dt className="text-subtle-foreground">{t(held ? 'cnkdTotalVat' : 'cnkdTotalTax')}</dt>
              <dd className="tabular-nums" data-testid="household-cnkd-tax">
                {f.money(data.totals.tax, 'VND')}
                {provisional}
              </dd>
              <dt className="text-subtle-foreground">{t('cnkdWithheld')}</dt>
              <dd className="tabular-nums" data-testid="household-cnkd-withheld">
                {f.money(data.withheld.total, 'VND')}
              </dd>
              {data.exempt && data.exempt !== '0' && (
                <>
                  <dt className="text-subtle-foreground">{t('cnkdExempt')}</dt>
                  <dd className="tabular-nums" data-testid="household-cnkd-exempt">
                    {f.money(data.exempt, 'VND')}
                    {provisional}
                  </dd>
                </>
              )}
              <dt className="font-medium text-foreground">{t('cnkdDue')}</dt>
              <dd className="font-medium tabular-nums" data-testid="household-cnkd-due">
                {data.due === null ? t(data.pitHeld ? 'cnkdDuePitHeld' : 'cnkdDuePending') : f.money(data.due, 'VND')}
                {data.due === null ? null : provisional}
              </dd>
              {data.overpaid && data.overpaid !== '0' && (
                <>
                  <dt className="text-subtle-foreground">{t('cnkdOverpaid')}</dt>
                  <dd className="tabular-nums">
                    {f.money(data.overpaid, 'VND')}
                    {provisional}
                  </dd>
                </>
              )}
            </dl>
          )}
          <VatCutNotes cut={data.vatCut} prefix="household-cnkd" mark={provisional} />
          <YearToDateNotes
            ytd={data.yearToDate}
            prefix="household-cnkd-ytd"
            mark={provisional}
            withPit={!held}
            separatePitCut={!held}
            trades={trades}
            draft={deductionDraft}
            badDraft={badDeduction}
            onChangeDraft={(trade, value) => {
              const base: Record<string, string> = {};
              for (const tr of trades) {
                base[tr] = deductionDraft?.[tr] ?? data.yearToDate.deductionAllocation.find((a) => a.trade === tr)?.amount ?? '0';
              }
              base[trade] = value;
              setDeductionDraft(base);
            }}
            onResetDraft={() => setDeductionDraft(null)}
          />
          {data.platformWithheldRevenue !== '0' && (
            <div className="mt-3 rounded-md border border-border bg-muted/40 p-3 text-sm" data-testid="household-cnkd-platform-revenue">
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                <dt className="text-subtle-foreground">{t('cnkdPlatformRevenue')}</dt>
                <dd className="tabular-nums font-medium">{f.money(data.platformWithheldRevenue, 'VND')}</dd>
              </dl>
              <p className="mt-1 text-xs text-muted-foreground">{t('cnkdPlatformRevenueHint')}</p>
            </div>
          )}
          <p className="mt-3 text-xs text-muted-foreground">{t(isMonthlySheet ? 'cnkdWithheldHintMonthly' : 'cnkdWithheldHint')}</p>
          {data.withheld.settlements.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-sm">
              {data.withheld.settlements.map((w) => (
                <li key={w.id}>{t('cnkdWithheldLine', { platform: w.platform, from: f.date(w.periodStart), to: f.date(w.periodEnd), amount: f.money(w.taxWithheld, 'VND') })}</li>
              ))}
            </ul>
          )}
          {!held && <p className="mt-3 text-xs text-muted-foreground">{t('cnkdExemptNote')}</p>}
          <HtkkXmlDraftCard
            key={`${entityId}:${periodSlug}`}
            form="01/CNKD"
            legalEntityId={entityId}
            cnkdInput={valid && !badDeduction ? worksheetInput : undefined}
            disabled={held || periodOpen}
            defaultPeriod={periodSlug}
            defaultExpectedAmount={data.due ?? undefined}
          />
        </>
      )}
    </Card>
  );
}

// The Decree 174 VAT cut under the totals of a book (#3710): the cut and the VAT payable when the profile answered yes, and when it did not answer, what the VAT would be if the household were eligible.
function VatCutNotes({ cut, prefix, mark }: { cut: HouseholdVatCut; prefix: string; mark: ReactNode }) {
  const t = useTranslations('household');
  const f = useFormat();
  return (
    <>
      {cut.applied && cut.total && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid={`${prefix}-vatcut`}>
          <dt className="text-subtle-foreground">{t('vatCutLine', { percent: cut.percent })}</dt>
          <dd className="tabular-nums" data-testid={`${prefix}-vatcut-amount`}>
            {f.money(cut.total.cut, 'VND')}
            {mark}
          </dd>
          <dt className="text-subtle-foreground">{t('vatCutPayable')}</dt>
          <dd className="tabular-nums" data-testid={`${prefix}-vatcut-payable`}>
            {f.money(cut.total.vatPayable, 'VND')}
            {mark}
          </dd>
        </dl>
      )}
      {cut.ifEligible && (
        <Alert className="mt-3" data-testid={`${prefix}-vatcut-ask`}>
          <AlertDescription>
            {t('vatCutIfEligible', { vat: f.money(cut.ifEligible.vatPayable, 'VND'), cut: f.money(cut.ifEligible.cut, 'VND') })}
            {mark}
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}

// The yearly rule under the totals of a book (#3710 slice 3, #6783, Decree 68 Art. 4.3): tax is on the year-to-date revenue, nothing is owed up to the threshold, VAT is on all revenue above it and PIT only on the
// part above it. The threshold deduction is shared across trades with the optimal default (highest PIT rate first) pre-selected, editable per trade, and accompanied by a deterministic note from Ly (works with AI off).
function YearToDateNotes({
  ytd,
  prefix,
  mark,
  withPit,
  separatePitCut = false,
  trades,
  draft,
  badDraft,
  onChangeDraft,
  onResetDraft,
}: {
  ytd: HouseholdYearToDate;
  prefix: string;
  mark: ReactNode;
  withPit: boolean;
  separatePitCut?: boolean;
  trades: readonly string[];
  draft: Record<string, string> | null;
  badDraft: boolean;
  onChangeDraft: (trade: string, value: string) => void;
  onResetDraft: () => void;
}) {
  const t = useTranslations('household');
  const f = useFormat();
  const pay = ytd.payable;
  const amount = ytd.threshold ? f.money(ytd.threshold.amount, 'VND') : '';
  const allocMap = new Map<string, string>(ytd.deductionAllocation.map((a) => [a.trade, a.amount]));
  const isCustom = draft !== null || ytd.deductionMode === 'custom';
  const showAllocation = withPit && ytd.crossed && (pay !== null || draft !== null) && trades.length > 0;
  return (
    <section className="mt-3" data-testid={prefix}>
      <h3 className="mb-1 text-sm font-semibold text-foreground">{t('ytdTitle', { year: String(ytd.year) })}</h3>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-subtle-foreground">{t('ytdRevenue')}</dt>
        <dd className="tabular-nums" data-testid={`${prefix}-revenue`}>
          {f.money(ytd.revenueToDate, 'VND')}
        </dd>
        {ytd.threshold && (
          <>
            <dt className="text-subtle-foreground">{t('ytdThreshold')}</dt>
            <dd className="tabular-nums" data-testid={`${prefix}-threshold`}>
              {f.money(ytd.threshold.amount, 'VND')}
            </dd>
          </>
        )}
      </dl>
      <p className="mt-1 text-sm text-muted-foreground" data-testid={`${prefix}-state`}>
        {ytd.crossed ? t(withPit ? 'ytdCrossed' : 'ytdCrossedVat') : t('ytdBelow')}
      </p>
      {showAllocation && (
        <fieldset className="mt-3 rounded-md border p-3" data-testid={`${prefix}-deduction`}>
          <legend className="px-1 text-xs font-medium text-foreground">
            {t('ytdDeductionAllocationTitle', { amount })}{' '}
            <Badge variant="secondary" className="ml-1" data-testid={`${prefix}-deduction-mode`}>
              {t(isCustom ? 'ytdDeductionCustomBadge' : 'ytdDeductionDefaultBadge')}
            </Badge>
          </legend>
          <div className="mb-2 flex items-center gap-1.5">
            <p className="text-xs text-muted-foreground">{t('ytdDeductionAllocationHint', { amount })}</p>
            <InfoPopover label={t('ytdDeductionAllocationTitle', { amount })} side="top" align="start">
              {t('ytdDeductionAllocationHintInfo', { amount })}
            </InfoPopover>
          </div>
          {badDraft && (
            <p className="mb-2 text-xs text-destructive" role="alert" data-testid={`${prefix}-deduction-invalid`}>
              {t('ytdDeductionInvalid', { amount })}
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            {trades.map((x) => {
              const current = draft !== null ? (draft[x] ?? '') : (allocMap.get(x) ?? '0');
              return (
                <div key={x} className="space-y-1">
                  <Label htmlFor={`${prefix}-deduction-${x}`}>{t(`tradeNames.${x as (typeof HOUSEHOLD_TRADES)[number]}`)}</Label>
                  <Input
                    id={`${prefix}-deduction-${x}`}
                    className="min-h-11 w-44 tabular-nums"
                    inputMode="decimal"
                    aria-invalid={badDraft || undefined}
                    value={current}
                    onChange={(e) => onChangeDraft(x, e.target.value)}
                    data-testid={`${prefix}-deduction-input-${x}`}
                  />
                </div>
              );
            })}
          </div>
          {ytd.deductionAllocation.length > 0 && (
            <ul className="mt-2 list-disc pl-5 text-xs text-muted-foreground" data-testid={`${prefix}-deduction-summary`}>
              {ytd.deductionAllocation.map((a) => (
                <li key={a.trade} data-testid={`${prefix}-deduction-item-${a.trade}`}>
                  {t(`tradeNames.${a.trade}`)}: <span className="tabular-nums font-medium text-foreground">{f.money(a.amount, 'VND')}</span>
                </li>
              ))}
            </ul>
          )}
          {isCustom && (
            <Button type="button" variant="outline" className="mt-2 min-h-11" onClick={onResetDraft} data-testid={`${prefix}-deduction-reset`}>
              {t('ytdDeductionReset')}
            </Button>
          )}
          <section className="mt-3 rounded-md bg-muted/50 p-2.5" role="note" aria-labelledby={`${prefix}-ly-title`} data-testid={`${prefix}-ly-note`}>
            <h4 id={`${prefix}-ly-title`} className="text-xs font-medium text-muted-foreground">
              {t('ytdDeductionLyTitle')}
            </h4>
            <p className="mt-0.5 text-xs text-foreground">{t(isCustom ? 'ytdDeductionLyCustom' : 'ytdDeductionLyDefault', { amount })}</p>
          </section>
        </fieldset>
      )}
      {withPit && ytd.deductionShort && (
        <Alert className="mt-2" data-testid={`${prefix}-short`}>
          <AlertDescription>{t('ytdShort', { amount })}</AlertDescription>
        </Alert>
      )}
      {pay && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid={`${prefix}-payable`}>
          <dt className="text-subtle-foreground">{t('ytdVatPayable')}</dt>
          <dd className="tabular-nums whitespace-nowrap" data-testid={`${prefix}-vat`}>
            {f.money(pay.vat, 'VND')}
            {mark}
          </dd>
          {!isZeroAmount(pay.vatCut) && (
            <>
              <dt className="text-subtle-foreground">{t('ytdVatCut')}</dt>
              <dd className="tabular-nums whitespace-nowrap" data-testid={`${prefix}-vatcut`}>
                {f.money(pay.vatCut, 'VND')}
                {mark}
              </dd>
            </>
          )}
          {withPit && (
            <>
              <dt className="text-subtle-foreground">{t(separatePitCut ? 'ytdPitPayableCnkd' : 'ytdPitPayable')}</dt>
              <dd className="tabular-nums whitespace-nowrap" data-testid={`${prefix}-pit`}>
                {f.money(separatePitCut ? pay.pitBefore : pay.pit, 'VND')}
                {mark}
              </dd>
            </>
          )}
          {withPit && ytd.pitCut && (ytd.pitCut.applied || !isZeroAmount(pay.pitCut)) && (
            <>
              <dt className="text-subtle-foreground">{t(separatePitCut ? 'ytdPitCutSeparate' : 'ytdPitCut', { percent: ytd.pitCut.percent })}</dt>
              <dd className="tabular-nums whitespace-nowrap" data-testid={`${prefix}-pitcut`}>
                {f.money(pay.pitCut, 'VND')}
                {mark}
              </dd>
            </>
          )}
        </dl>
      )}
    </section>
  );
}

const GROUPS = [1, 2, 3] as const;

function ProfileForm({ entityId, onDone }: { entityId: string; onDone: () => void }) {
  const t = useTranslations('household');
  const [effectiveFrom, setEffectiveFrom] = useState(vietnamToday());
  const [taxGroup, setTaxGroup] = useState<1 | 2 | 3>(1);
  const [method, setMethod] = useState<'percentage' | 'income'>('percentage');
  const [trades, setTrades] = useState<string[]>(['goods']);
  const [einvoice, setEinvoice] = useState(false);
  const [vatCut, setVatCut] = useState<'' | 'yes' | 'no'>('');
  const [name, setName] = useState('');
  // One key per request is not needed: a profile row is refused when it repeats a date, so a retry cannot add a second one.
  const pitMethod: HouseholdProfileSet['pitMethod'] = taxGroup === 1 ? null : taxGroup === 3 ? 'income' : method;
  const save = useMutation({
    mutationFn: () =>
      client.household.profileSet({
        legalEntityId: entityId,
        effectiveFrom,
        taxGroup,
        pitMethod,
        trades: HOUSEHOLD_TRADES.filter((x) => trades.includes(x)),
        einvoiceRegistered: einvoice,
        representativeName: name.trim() === '' ? null : name.trim(),
        vatCutEligible: vatCut === '' ? null : vatCut,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries();
      onDone();
    },
  });
  return (
    <form
      className="mt-3 space-y-3 border-t pt-3"
      data-testid="household-profile-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!save.isPending && trades.length > 0 && effectiveFrom !== '') save.mutate();
      }}
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="hh-from">{t('effectiveFrom')}</Label>
          <DateInput id="hh-from" className="w-44" value={effectiveFrom} onChange={setEffectiveFrom} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hh-group">{t('taxGroup')}</Label>
          <NativeSelect id="hh-group" value={String(taxGroup)} onChange={(e) => setTaxGroup(Number(e.target.value) as 1 | 2 | 3)}>
            {GROUPS.map((g) => (
              <NativeSelectOption key={g} value={String(g)}>
                {t(`groups.group${g}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        {taxGroup === 2 && (
          <div className="space-y-1">
            <Label htmlFor="hh-method">{t('pitMethod')}</Label>
            <NativeSelect id="hh-method" value={method} onChange={(e) => setMethod(e.target.value as 'percentage' | 'income')}>
              <NativeSelectOption value="percentage">{t('methods.percentage')}</NativeSelectOption>
              <NativeSelectOption value="income">{t('methods.income')}</NativeSelectOption>
            </NativeSelect>
          </div>
        )}
      </div>
      <fieldset className="flex flex-wrap gap-4">
        <legend className="mb-1 text-xs text-subtle-foreground">{t('trades')}</legend>
        {HOUSEHOLD_TRADES.map((x) => (
          <label key={x} className="flex min-h-11 items-center gap-2 text-sm md:min-h-0">
            <Checkbox checked={trades.includes(x)} onCheckedChange={(on) => setTrades(on === true ? [...trades, x] : trades.filter((y) => y !== x))} />
            {t(`tradeNames.${x}`)}
          </label>
        ))}
      </fieldset>
      <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-0">
        <Checkbox checked={einvoice} onCheckedChange={(on) => setEinvoice(on === true)} />
        {t('einvoice')}
      </label>
      <div className="space-y-1">
        <div className="flex items-center gap-1.5">
          <Label htmlFor="hh-vatcut">{t('vatCutQuestion')}</Label>
          <InfoPopover label={t('vatCutQuestion')} side="top" align="start">
            {t('vatCutHintInfo')}
          </InfoPopover>
        </div>
        <NativeSelect id="hh-vatcut" value={vatCut} onChange={(e) => setVatCut(e.target.value as '' | 'yes' | 'no')} data-testid="household-profile-vatcut">
          <NativeSelectOption value="">{t('vatCutAnswerNone')}</NativeSelectOption>
          <NativeSelectOption value="yes">{t('vatCutAnswerYes')}</NativeSelectOption>
          <NativeSelectOption value="no">{t('vatCutAnswerNo')}</NativeSelectOption>
        </NativeSelect>
        <p className="max-w-xl text-xs text-muted-foreground">{t('vatCutHint')}</p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="hh-name">{t('representative')}</Label>
        <Input id="hh-name" className="max-w-sm" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="flex gap-2">
        <Button type="submit" size="sm" loading={save.isPending} data-testid="household-profile-save">
          {t('save')}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>
          {t('cancel')}
        </Button>
      </div>
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </form>
  );
}

function ProfileCard({ entityId, canEdit }: { entityId: string; canEdit: boolean }) {
  const t = useTranslations('household');
  const f = useFormat();
  const [editing, setEditing] = useState(false);
  const view = useQuery(orpc.household.profile.queryOptions({ input: { legalEntityId: entityId } }));
  const p = view.data?.profile ?? null;
  return (
    <Card padding="md" className="mb-6 block" data-testid="household-profile">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{t('profileTitle')}</h2>
          <p className="text-sm text-muted-foreground">{t('profileHint')}</p>
        </div>
        {canEdit && !editing && (
          <Button variant="outline" size="sm" onClick={() => setEditing(true)} data-testid="household-profile-edit">
            {p ? t('change') : t('set')}
          </Button>
        )}
      </div>
      {view.isLoading && <CardSkeleton />}
      {view.error && <ErrorText>{errorMessage(view.error)}</ErrorText>}
      {view.data && !p && <p className="mt-2 text-sm text-muted-foreground">{t('noProfile')}</p>}
      {p && (
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-subtle-foreground">{t('effectiveFrom')}</dt>
          <dd>{f.date(p.effectiveFrom)}</dd>
          <dt className="text-subtle-foreground">{t('taxGroup')}</dt>
          <dd>{p.taxGroup >= 1 && p.taxGroup <= 3 ? t(`groups.group${p.taxGroup as 1 | 2 | 3}`) : String(p.taxGroup)}</dd>
          {p.pitMethod && (
            <>
              <dt className="text-subtle-foreground">{t('pitMethod')}</dt>
              <dd>{t(`methods.${p.pitMethod}`)}</dd>
            </>
          )}
          <dt className="text-subtle-foreground">{t('trades')}</dt>
          <dd>{p.trades.map((x) => t(`tradeNames.${x}`)).join(', ')}</dd>
          <dt className="text-subtle-foreground">{t('einvoice')}</dt>
          <dd>{p.einvoiceRegistered ? t('yes') : t('no')}</dd>
          <dt className="text-subtle-foreground">{t('vatCutProfile')}</dt>
          <dd data-testid="household-profile-vatcut-answer">{p.vatCutEligible === 'yes' ? t('vatCutAnswerYes') : p.vatCutEligible === 'no' ? t('vatCutAnswerNo') : t('vatCutAnswerNone')}</dd>
          {p.representativeName && (
            <>
              <dt className="text-subtle-foreground">{t('representative')}</dt>
              <dd>{p.representativeName}</dd>
            </>
          )}
        </dl>
      )}
      {view.data && view.data.books.length > 0 && (
        <div className="mt-4" data-testid="household-books">
          <p className="text-xs font-medium text-muted-foreground">{t('booksTitle')}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
            {view.data.books.map((b) => (
              <li key={b.book}>
                {b.name}
                {b.book !== 'S1a' && b.book !== 'S2a' && b.book !== 'S2b' && b.book !== 'S2c' && b.book !== 'S2d' && b.book !== 'S2e' && <span className="text-subtle-foreground"> {t('comingSoon')}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {view.data?.commentary && (
        <CollapsibleAlertBar tone="info" title={t('profileTitle')} defaultOpen className="mt-3" data-testid="household-commentary">
          <p>{t('commentary')}</p>
        </CollapsibleAlertBar>
      )}
      {editing && <ProfileForm entityId={entityId} onDone={() => setEditing(false)} />}
    </Card>
  );
}

export function HouseholdPage({ initialEntityId }: { initialEntityId?: string | undefined } = {}) {
  const t = useTranslations('household');
  const org = useQuery(orpc.org.get.queryOptions());
  const entities = useQuery(orpc.bookEntities.list.queryOptions());
  const households = useMemo(() => (entities.data ?? []).filter((e) => e.kind === 'household'), [entities.data]);
  // A notice opens the household it is about (?legalEntityId=, read by the route and passed in); without one, the first.
  const [picked, setPicked] = useState<string | null>(initialEntityId ?? null);
  const entity = households.find((e) => e.id === picked) ?? households[0] ?? null;
  const canEdit = org.data?.role === 'owner' || org.data?.role === 'admin';
  const view = useQuery({ ...orpc.household.profile.queryOptions({ input: { legalEntityId: entity?.id ?? '' } }), enabled: entity !== null });
  const hasS1a = view.data?.books.some((b) => b.book === 'S1a') ?? false;
  const hasS2a = view.data?.books.some((b) => b.book === 'S2a') ?? false;
  const hasS2b = view.data?.books.some((b) => b.book === 'S2b') ?? false;
  const hasS2c = view.data?.books.some((b) => b.book === 'S2c') ?? false;
  const hasS2d = view.data?.books.some((b) => b.book === 'S2d') ?? false;
  const hasS2e = view.data?.books.some((b) => b.book === 'S2e') ?? false;
  // The quarterly worksheet is for the two methods that file it (group 1 files none): by percentage, and on income with the provisional PIT held (#6784).
  const cnkdTrades = view.data?.profile?.pitMethod ? view.data.profile.trades : null;
  const cnkdIncome = view.data?.profile?.pitMethod === 'income';
  // The yearly finalization worksheet is for the income method alone (the percentage method files the quarterly 01/CNKD).
  const qttIncome = view.data?.profile?.pitMethod === 'income';
  const profile = view.data?.profile ?? null;
  const bookCount = view.data?.books.length ?? 0;
  const [activeTab, setActiveTab] = useUrlTab(HOUSEHOLD_TABS, 'books');
  const [bookTab, setBookTab] = useUrlTab(HOUSEHOLD_BOOK_KEYS, 'S1a', 'book');
  const activeBooks: ReadonlyArray<{ key: HouseholdBookKey; node: ReactNode }> = entity
    ? [
        ...(hasS1a ? [{ key: 'S1a' as const, node: <S1aBook key={entity.id} entityId={entity.id} /> }] : []),
        ...(hasS2a ? [{ key: 'S2a' as const, node: <S2aBook key={entity.id} entityId={entity.id} /> }] : []),
        ...(hasS2b ? [{ key: 'S2b' as const, node: <S2aBook key={`${entity.id}-s2b`} entityId={entity.id} variant="S2b" /> }] : []),
        ...(hasS2c ? [{ key: 'S2c' as const, node: <S2cBook key={entity.id} entityId={entity.id} /> }] : []),
        ...(hasS2d ? [{ key: 'S2d' as const, node: <S2dBook key={`${entity.id}-s2d`} entityId={entity.id} /> }] : []),
        ...(hasS2e ? [{ key: 'S2e' as const, node: <S2eBook key={`${entity.id}-s2e`} entityId={entity.id} /> }] : []),
      ]
    : [];
  const resolvedBookTab: HouseholdBookKey | undefined = activeBooks.some((b) => b.key === bookTab) ? bookTab : activeBooks[0]?.key;
  return (
    <PageCanvas>
      <PageHeader title={t('title')} subtitle={t('subtitle')} info={t('subtitleInfo')} />
      {entities.isLoading ? (
        <CardSkeleton />
      ) : entities.error ? (
        <ErrorText>{errorMessage(entities.error)}</ErrorText>
      ) : !entity ? (
        <Empty title={t('noHousehold')} hint={t('noHouseholdHint')} />
      ) : (
        <>
          {households.length > 1 && (
            <div className="mb-4 space-y-1">
              <Label htmlFor="household-entity">{t('entity')}</Label>
              <NativeSelect id="household-entity" className="w-80 max-w-full" value={entity.id} onChange={(e) => setPicked(e.target.value)}>
                {households.map((e) => (
                  <NativeSelectOption key={e.id} value={e.id}>
                    {e.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          {profile && (
            <StatStrip columns={3}>
              <StatCard
                label={t('taxGroup')}
                value={
                  <span className="text-base font-medium leading-snug">
                    {profile.taxGroup >= 1 && profile.taxGroup <= 3 ? t(`groups.group${profile.taxGroup as 1 | 2 | 3}`) : String(profile.taxGroup)}
                  </span>
                }
              />
              <StatCard
                label={t('pitMethod')}
                value={<span className="text-base font-medium leading-snug">{profile.pitMethod ? t(`methods.${profile.pitMethod}`) : '-'}</span>}
              />
              <StatCard
                label={t('booksTitle')}
                value={t('stats.booksCount', { count: String(bookCount) })}
              />
            </StatStrip>
          )}
          <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as (typeof HOUSEHOLD_TABS)[number])}>
            <div className="-mb-1 overflow-x-auto pb-1">
              <TabsList variant="line" className="w-max min-w-full justify-start border-b border-border">
                <TabsTrigger value="books" className="flex-none px-3" data-testid="household-tab-books">
                  {t('tabs.books')}
                </TabsTrigger>
                <TabsTrigger value="returns" className="flex-none px-3" data-testid="household-tab-returns">
                  {t('tabs.returns')}
                </TabsTrigger>
                <TabsTrigger value="profile" className="flex-none px-3" data-testid="household-tab-profile">
                  {t('tabs.profile')}
                </TabsTrigger>
              </TabsList>
            </div>
            <TabsContent value="books" keepMounted className="pt-4">
              {activeBooks.length > 1 && resolvedBookTab ? (
                <Tabs
                  value={resolvedBookTab}
                  onValueChange={(v) => setBookTab(v as HouseholdBookKey)}
                  data-testid="household-book-tabs"
                >
                  <div className="mb-4 overflow-x-auto pb-1">
                    <TabsList className="w-max">
                      {activeBooks.map((b) => (
                        <TabsTrigger key={b.key} value={b.key} className="flex-none px-3" data-testid={`household-book-tab-${b.key.toLowerCase()}`}>
                          {t(`bookTabs.${b.key}`)}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </div>
                  {activeBooks.map((b) => (
                    <TabsContent key={b.key} value={b.key} keepMounted>
                      {b.node}
                    </TabsContent>
                  ))}
                </Tabs>
              ) : (
                activeBooks.map((b) => b.node)
              )}
            </TabsContent>
            <TabsContent value="returns" keepMounted className="pt-4">
              {cnkdTrades && <CnkdReturn key={`${entity.id}-${cnkdIncome ? 'income' : 'percentage'}`} entityId={entity.id} trades={cnkdTrades} income={cnkdIncome} />}
              {qttIncome && <QttReturn key={`${entity.id}-qtt`} entityId={entity.id} canEdit={canEdit} />}
            </TabsContent>
            <TabsContent value="profile" keepMounted className="pt-4">
              <div className="grid items-start gap-6 lg:grid-cols-2 [&>*]:mb-0">
                <ProfileCard key={entity.id} entityId={entity.id} canEdit={canEdit} />
                <HouseholdCalendar key={`${entity.id}-calendar`} entityId={entity.id} />
              </div>
            </TabsContent>
          </Tabs>
        </>
      )}
    </PageCanvas>
  );
}
