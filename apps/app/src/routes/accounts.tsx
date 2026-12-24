// The org's chart of accounts in Settings (issue #319, #12112): standard chart accounts are shared and read-only;
// owners and admins add sub-accounts under them (a bank account per bank, a cost center), rename them, and stop or
// resume using them, while any member can browse, search, filter by class, and export the Chart of Accounts to CSV.
// A sub-account is never deleted, so every posted entry keeps its account. The server enforces every rule; the screen
// only offers what can succeed and shows the server's reason otherwise.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { normalizeAccountCode, vietnamToday } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { FormDialog } from '../components/form-dialog.tsx';
import { DuplicateHint } from '../components/form-panel.tsx';
import { ErrorText, Field, LoadError, RowsSkeleton, TableSkeleton } from '../components/ui.tsx';
import {
  ACCOUNT_BROWSER_FILTERS,
  accountLabel,
  buildChartOfAccountsCsv,
  chartOfAccountsCsvFilename,
  classifyAccountClass,
  countChartOfAccountsByFilter,
  detectChartStyle,
  downloadChartOfAccountsCsv,
  filterChartOfAccounts,
  parentChoices,
  subAccounts,
  type AccountBrowserFilter,
  type ChartAccount,
} from '../lib/accounts.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { duplicateAccountCode } from '../lib/duplicates.ts';

const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.accounts.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.parties.list.key() });
};

export function AddSubAccountDialog({
  accounts,
  isGlobal = false,
  onClose,
}: {
  accounts: readonly ChartAccount[];
  isGlobal?: boolean | undefined;
  onClose: () => void;
}) {
  const t = useTranslations('accounts');
  const parents = parentChoices(accounts);
  const [parentCode, setParentCode] = useState('');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const create = useMutation(
    orpc.accounts.create.mutationOptions({
      onSuccess: () => {
        refresh();
        onClose();
      },
    }),
  );
  // A code that exists is flagged while it is typed (the server refuses it too).
  const repeated = duplicateAccountCode(accounts, code);
  const pickParent = (value: string) => {
    setParentCode(value);
    // Start the code with the parent's, the part every sub-account code shares.
    if (value && !code.startsWith(value)) setCode(value);
  };
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!parentCode || !name.trim() || !code.trim() || repeated) return;
    create.mutate({ parentCode, code: normalizeAccountCode(code), name: name.trim() });
  }
  return (
    <FormDialog
      title={t('addTitle')}
      description={isGlobal ? t('globalAddHint') : t('addHint')}
      busy={create.isPending}
      dirty={name.trim() !== '' || parentCode !== '' || code.trim() !== ''}
      submitLabel={t('add')}
      submitDisabled={!parentCode || !name.trim() || !code.trim() || repeated !== null}
      onClose={onClose}
      onSubmit={submit}
    >
      {/* The name first: it is what the owner knows ("Vietcombank"); the parent and the code follow from it. */}
      <Field label={t('name')}>
        {(control) => <Input {...control} className="max-md:min-h-11 pointer-coarse:min-h-11" required maxLength={200} placeholder={isGlobal ? t('globalNamePlaceholder') : t('namePlaceholder')} value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <Field label={t('parent')}>
        {(control) => (
          <NativeSelect {...control} className="max-md:min-h-11 pointer-coarse:min-h-11" value={parentCode} required onChange={(e) => pickParent(e.target.value)}>
            <NativeSelectOption value="">{t('pickParent')}</NativeSelectOption>
            {parents.map((a) => (
              <NativeSelectOption key={a.code} value={a.code}>
                {accountLabel(a)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label={t('code')}>
        {(control) => <Input {...control} className="font-mono max-md:min-h-11 pointer-coarse:min-h-11" required maxLength={31} placeholder={isGlobal ? (parentCode ? `${parentCode}.CHECKING` : undefined) : t('codePlaceholder')} value={code} onChange={(e) => setCode(e.target.value)} />}
      </Field>
      <DuplicateHint testId="account-code-duplicate">{repeated ? t('duplicate', { code: repeated.code, name: repeated.name }) : null}</DuplicateHint>
      {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
    </FormDialog>
  );
}

function SubAccountRow({ account, canManage }: { account: ChartAccount; canManage: boolean }) {
  const t = useTranslations('accounts');
  const tc = useTranslations('common');
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(account.name);
  const update = useMutation(
    orpc.accounts.update.mutationOptions({
      onSuccess: () => {
        setRenaming(false);
        refresh();
      },
    }),
  );
  const label = accountLabel(account);
  return (
    <li className="py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {renaming ? (
          <form
            className="accounting-panel-reveal flex min-w-0 flex-1 flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              update.mutate({ code: account.code, name: name.trim() });
            }}
          >
            <span className="shrink-0 py-1.5 font-mono text-foreground">{account.code}</span>
            <Input className="min-w-40 flex-1 max-md:min-h-11 pointer-coarse:min-h-11" required maxLength={200} aria-label={t('renameOf', { code: account.code })} value={name} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" variant="outline" size="sm" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" loading={update.isPending}>
              {t('save')}
            </Button>
            <Button type="button" variant="ghost" size="sm" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setRenaming(false)}>
              {tc('cancel')}
            </Button>
          </form>
        ) : (
          <div className="min-w-0">
            <p className="truncate text-foreground">
              <span className="font-mono">{account.code}</span> · {account.name}
            </p>
            <p className="text-xs text-subtle-foreground">{t('under', { parent: account.parentCode ?? '', root: account.rootCode })}</p>
          </div>
        )}
        {!renaming && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {!account.active && (
              <Badge variant="secondary" className="accounting-status-badge">
                {t('inactive')}
              </Badge>
            )}
            {canManage && (
              <>
                <Button variant="ghost" size="sm" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" disabled={update.isPending} onClick={() => setRenaming(true)} aria-label={t('renameOf', { code: account.code })}>
                  {t('rename')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  loading={update.isPending && update.variables?.active !== undefined}
                  disabled={update.isPending}
                  onClick={() => update.mutate({ code: account.code, active: !account.active })}
                  aria-label={account.active ? t('deactivateOf', { account: label }) : `${t('reactivate')}: ${label}`}
                >
                  {account.active ? t('deactivate') : t('reactivate')}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {update.error && (
        <div className="accounting-panel-reveal mt-2">
          <ErrorText>{errorMessage(update.error)}</ErrorText>
        </div>
      )}
    </li>
  );
}

const EMPTY_ACCOUNTS: readonly ChartAccount[] = [];

export function ChartOfAccountsCard({
  canManage,
  isGlobal,
  orgSlug,
  defaultBrowserOpen = false,
}: {
  canManage: boolean;
  isGlobal?: boolean | undefined;
  orgSlug?: string | undefined;
  defaultBrowserOpen?: boolean | undefined;
}) {
  const t = useTranslations('accounts');
  const entity = useChosenEntity();
  const todayYmd = vietnamToday();
  // Sub-account CRUD (finance.account.create/update) always targets the org's TT133 + custom sub-account list.
  const accounts = useQuery(orpc.accounts.list.queryOptions());
  // The full COA browser and CSV export resolve the entity's active regime chart (TT133, TT99, US GAAP, UK GAAP, IFRS).
  const browserInput = useMemo(
    () => (entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : { date: todayYmd }),
    [entity.legalEntityId, todayYmd],
  );
  const browserAccountsQuery = useQuery({
    ...orpc.accounts.list.queryOptions({ input: browserInput }),
    enabled: entity.ready,
  });
  const allAccounts = accounts.data ?? EMPTY_ACCOUNTS;
  const browserAccounts = browserAccountsQuery.data ?? EMPTY_ACCOUNTS;
  const own = subAccounts(allAccounts);
  const [adding, setAdding] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(defaultBrowserOpen);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<AccountBrowserFilter>('all');
  const [showInactive, setShowInactive] = useState(false);
  const browserPanelId = useId();
  const searchId = useId();

  // Derive chart style from the loaded rows first so a Global org with TT133 fallback rows is never misclassified.
  const chartStyle = useMemo(
    () => (browserAccounts.length > 0 ? detectChartStyle(browserAccounts) : isGlobal ? 'global' : 'vn'),
    [browserAccounts, isGlobal],
  );
  const filterCounts = useMemo(
    () => countChartOfAccountsByFilter(browserAccounts, { query, includeInactive: showInactive, style: chartStyle }),
    [browserAccounts, query, showInactive, chartStyle],
  );
  const filtered = useMemo(
    () => filterChartOfAccounts(browserAccounts, { query, filter, includeInactive: showInactive, style: chartStyle }),
    [browserAccounts, query, filter, showInactive, chartStyle],
  );

  // Sub-accounts exist only under the TT133 chart (finance.account.create, #1403): on a US GAAP, UK GAAP or IFRS chart the
  // parent list would be Vietnam's, and nothing could be posted to what it makes.
  const canHaveSubAccounts = !(isGlobal && chartStyle === 'global');
  const hasActiveFilters = query !== '' || filter !== 'all' || showInactive;
  const activeAccounts = useMemo(
    () => filterChartOfAccounts(browserAccounts, { includeInactive: false, style: chartStyle }),
    [browserAccounts, chartStyle],
  );
  const exportedAccounts = browserOpen ? filtered : activeAccounts;
  const resetFilters = () => {
    setQuery('');
    setFilter('all');
    setShowInactive(false);
  };
  const handleExportCsv = () => {
    if (exportedAccounts.length === 0) return;
    const csv = buildChartOfAccountsCsv(exportedAccounts);
    const filename = chartOfAccountsCsvFilename(browserOpen ? filter : 'all', orgSlug);
    downloadChartOfAccountsCsv(filename, csv);
  };

  return (
    <Card className="accounting-entry-reveal block p-4" role="region" aria-label={t('title')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-muted-foreground">{t('title')}</p>
          <p className="mt-2 text-sm text-muted-foreground">{isGlobal ? t('globalIntro') : t('intro')}</p>
        </div>
        {!accounts.isLoading && !(accounts.error && !accounts.data) && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              aria-expanded={browserOpen}
              aria-controls={browserOpen ? browserPanelId : undefined}
              onClick={() => setBrowserOpen((prev) => !prev)}
              data-testid="coa-browser-toggle"
            >
              {browserOpen
                ? t('browseClose')
                : browserAccountsQuery.data
                  ? t('browseOpen', { count: String(browserAccounts.length) })
                  : t('browseOpenLoading')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              disabled={browserAccountsQuery.isPending || exportedAccounts.length === 0}
              aria-label={t('exportCsvLabel', { count: String(exportedAccounts.length) })}
              onClick={handleExportCsv}
              data-testid="coa-export-csv"
            >
              {t('exportCsv')}
            </Button>
          </div>
        )}
      </div>
      {(!browserOpen || browserAccountsQuery.isPending) && (
        <p className="sr-only" role="status" aria-live="polite" data-testid="coa-live-status" />
      )}
      {accounts.isLoading ? (
        <div aria-busy="true" className="accounting-shimmer" data-testid="coa-skeleton">
          <RowsSkeleton />
        </div>
      ) : accounts.error && !accounts.data ? (
        <LoadError error={accounts.error} refetch={accounts.refetch} isFetching={accounts.isFetching} />
      ) : (
        <>
          {!browserOpen && browserAccountsQuery.error && !browserAccountsQuery.data && (
            <div className="accounting-panel-reveal mt-3">
              <LoadError
                error={browserAccountsQuery.error}
                refetch={browserAccountsQuery.refetch}
                isFetching={browserAccountsQuery.isFetching}
              />
            </div>
          )}
          {own.length === 0 ? (
            <p className="mt-3 text-sm text-subtle-foreground">{canHaveSubAccounts || !browserAccountsQuery.data ? t('empty') : t('globalNoSubAccounts')}</p>
          ) : (
            <ul className="mt-3 divide-y">
              {own.map((a) => (
                <SubAccountRow key={a.code} account={a} canManage={canManage} />
              ))}
            </ul>
          )}
          {canManage && canHaveSubAccounts && (
            <div className="mt-4">
              <Button type="button" variant="outline" size="sm" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setAdding(true)}>
                {t('addTitle')}
              </Button>
            </div>
          )}
          {browserOpen && (
            <div id={browserPanelId} className="accounting-panel-reveal mt-4 space-y-3 border-t pt-4" data-testid="coa-browser-panel">
              {browserAccountsQuery.error && !browserAccountsQuery.data ? (
                <div className="accounting-panel-reveal">
                  <LoadError
                    error={browserAccountsQuery.error}
                    refetch={browserAccountsQuery.refetch}
                    isFetching={browserAccountsQuery.isFetching}
                  />
                </div>
              ) : browserAccountsQuery.isPending ? (
                // Search bar, class filter pills, and 6-column COA table near the heights they load into.
                <div aria-busy="true" className="accounting-shimmer space-y-3" data-testid="coa-browser-skeleton">
                  <div className="flex flex-wrap items-center gap-2">
                    <Skeleton className="h-11 min-w-48 flex-1 md:h-9" />
                    <Skeleton className="h-11 w-28 md:h-8" />
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {ACCOUNT_BROWSER_FILTERS.map((choice) => (
                      <Skeleton key={choice} className="h-11 w-20 rounded-md md:h-8" />
                    ))}
                  </div>
                  <TableSkeleton columns={6} rows={6} rowClassName="min-h-11 py-2" />
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <label htmlFor={searchId} className="sr-only">
                      {t('searchLabel')}
                    </label>
                    <Input
                      id={searchId}
                      type="search"
                      className="min-w-48 flex-1 max-md:min-h-11 pointer-coarse:min-h-11"
                      placeholder={isGlobal && chartStyle === 'global' ? t('globalSearchPlaceholder') : t('searchPlaceholder')}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      data-testid="coa-search-input"
                    />
                    {query !== '' && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => setQuery('')}
                        data-testid="coa-search-clear"
                      >
                        {t('clearSearch')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant={showInactive ? 'secondary' : 'outline'}
                      aria-pressed={showInactive}
                      className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => setShowInactive((prev) => !prev)}
                      data-testid="coa-toggle-inactive"
                    >
                      {t('showInactive')}
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filterGroupLabel')}>
                    {ACCOUNT_BROWSER_FILTERS.map((choice) => {
                      const active = filter === choice;
                      return (
                        <Button
                          key={choice}
                          type="button"
                          size="sm"
                          variant={active ? 'default' : 'outline'}
                          aria-pressed={active}
                          className="gap-1.5 max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => setFilter(choice)}
                          data-testid={`coa-filter-${choice}`}
                        >
                          <span>{t(`filters.${choice}`)}</span>
                          <span
                            className={cn(
                              'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 font-mono text-xs leading-none tabular-nums',
                              active ? 'bg-primary-foreground/20 text-primary-foreground' : 'bg-muted text-muted-foreground',
                            )}
                            data-testid={`coa-filter-count-${choice}`}
                          >
                            {String(filterCounts[choice])}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="coa-result-count">
                      {t('showingCount', { shown: String(filtered.length), total: String(browserAccounts.length) })}
                    </p>
                    {hasActiveFilters && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={resetFilters}
                        data-testid="coa-reset-filters"
                      >
                        {t('resetFilters')}
                      </Button>
                    )}
                  </div>
                  {filtered.length === 0 ? (
                    <div className="accounting-panel-reveal rounded-md border border-dashed p-4 text-center text-sm text-subtle-foreground" data-testid="coa-empty-matches">
                      <p>{t('noMatches')}</p>
                      {hasActiveFilters && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="mt-2 max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={resetFilters}
                        >
                          {t('resetFilters')}
                        </Button>
                      )}
                    </div>
                  ) : (
                    <div className="accounting-table-region">
                      <Table
                        container={{
                          tabIndex: 0,
                          role: 'region',
                          'aria-label': t('browserTableLabel'),
                          className: 'max-h-[420px] overflow-auto rounded-md border focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                        }}
                        data-testid="coa-browser-table"
                      >
                        <TableCaption className="sr-only">{t('browserTableLabel')}</TableCaption>
                        <TableHeader className="sticky top-0 z-10 bg-muted">
                          <TableRow>
                            <TableHead scope="col">{t('colCode')}</TableHead>
                            <TableHead scope="col">{t('colName')}</TableHead>
                            <TableHead scope="col">{t('colClass')}</TableHead>
                            <TableHead scope="col">{t('colParent')}</TableHead>
                            <TableHead scope="col">{t('colType')}</TableHead>
                            <TableHead scope="col">{t('colStatus')}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {filtered.map((account) => {
                            const accountClass = classifyAccountClass(account, chartStyle);
                            return (
                              <TableRow key={account.code}>
                                <TableHead scope="row" className="h-auto py-2 font-mono text-sm font-medium">
                                  {account.code}
                                </TableHead>
                                <TableCell className="min-w-44 whitespace-normal py-2 text-foreground">
                                  {account.name}
                                </TableCell>
                                <TableCell className="py-2 text-muted-foreground">
                                  {t(`classes.${accountClass}`)}
                                </TableCell>
                                <TableCell className="py-2 font-mono text-muted-foreground">
                                  {account.parentCode ?? '-'}
                                </TableCell>
                                <TableCell className="py-2">
                                  <Badge variant={account.custom ? 'default' : 'outline'} className="accounting-status-badge">
                                    {account.custom ? t('typeCustom') : t('typeStandard')}
                                  </Badge>
                                </TableCell>
                                <TableCell className="py-2">
                                  <Badge variant={account.active ? 'outline' : 'secondary'} className="accounting-status-badge">
                                    {account.active ? t('active') : t('inactive')}
                                  </Badge>
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          {adding && canHaveSubAccounts && <AddSubAccountDialog accounts={allAccounts} isGlobal={isGlobal} onClose={() => setAdding(false)} />}
        </>
      )}
    </Card>
  );
}
