// SPDX-License-Identifier: AGPL-3.0-only
// Preview-first CSV/TSV/XLSX schedule importer for manual cash-forecast items (#13683).
// - Parses spreadsheets entirely client-side via parseScheduleFile (reusing readFirstSheet with refuseMacros + refuseFormulas).
// - Works 100% deterministically with AI off using bilingual VI/EN heuristic matching and manual column pickers.
// - Optional metered AI column-mapping button sends only headers and masked sample shapes (digits -> '9', letters -> 'a', never raw labels or amounts)
//   to financeCashForecast.suggestImportColumns. Zero coworker chat drawer or direct coworker chat CTA (DESIGN.md 1.1).
// - Humans review valid/invalid rows and confirm before saving each selected row via Runtime.execute('finance.cash_forecast_item_set').
import { useMutation } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  CASH_FORECAST_ENTERED_CATEGORIES,
  CASH_FORECAST_ENTERED_DIRECTIONS,
  CASH_FORECAST_ENTERED_RECURRENCES,
  CASH_FORECAST_IMPORT_FIELDS,
  CASH_FORECAST_ITEMS_MAX,
  type CashForecastEnteredCategory,
  type CashForecastEnteredDirection,
  type CashForecastEnteredRecurrence,
  type CashForecastImportColumnsProposal,
  type CashForecastImportField,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { ErrorText, Field, MoneyText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  applyAiColumnAssignments,
  buildMaskedImportColumns,
  guessCashForecastColumnMapping,
  hasRequiredImportMapping,
  parseCashForecastImportRows,
  parseScheduleFile,
  type CashForecastColumnMapping,
  type CashForecastImportDefaults,
  type CashForecastImportFileError,
  type ParsedImportRow,
  type ParsedScheduleTable,
} from '../lib/cash-forecast-import.ts';
import { toast } from '../lib/toast.ts';

const PREVIEW_LIMIT = 100;

async function invalidateCashForecastAfterImport(): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.financeCashForecast.get.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.financeCashForecast.items.key() }),
  ]);
}

const DEFAULT_PREFS: CashForecastImportDefaults = {
  direction: 'out',
  category: 'other',
  recurrence: 'once',
};

export interface CashForecastImportPreviewTableProps {
  rows: readonly ParsedImportRow[];
  currency: string;
  validCount: number;
  allValidChecked: boolean;
  isBusy: boolean;
  savedRowNos: ReadonlySet<number>;
  excludedRowNos: ReadonlySet<number>;
  onToggleAllValid: (checked: boolean) => void;
  onToggleRow: (rowNo: number, checked: boolean) => void;
}

export function CashForecastImportPreviewTable({
  rows,
  currency,
  validCount,
  allValidChecked,
  isBusy,
  savedRowNos,
  excludedRowNos,
  onToggleAllValid,
  onToggleRow,
}: CashForecastImportPreviewTableProps) {
  const t = useTranslations('financeCashForecast.import');
  const tItems = useTranslations('financeCashForecast.items');
  const f = useFormat();

  return (
    <div className="max-h-72 overflow-x-auto rounded-md border">
      <Table>
        <caption className="sr-only">{t('previewCaption')}</caption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col" className="w-12 p-1">
              <div className="inline-flex min-h-11 min-w-11 items-center justify-center">
                <Checkbox
                  checked={allValidChecked}
                  disabled={validCount === 0 || isBusy}
                  aria-label={t('selectAllValid')}
                  onCheckedChange={(checked) => onToggleAllValid(checked === true)}
                  data-testid="cash-forecast-import-select-all"
                />
              </div>
            </TableHead>
            <TableHead scope="col">{t('columns.row')}</TableHead>
            <TableHead scope="col">{t('columns.status')}</TableHead>
            <TableHead scope="col">{t('fields.label')}</TableHead>
            <TableHead scope="col">{t('fields.direction')}</TableHead>
            <TableHead scope="col">{t('fields.category')}</TableHead>
            <TableHead scope="col" className="text-right">
              {t('fields.amount')}
            </TableHead>
            <TableHead scope="col">{t('fields.firstDate')}</TableHead>
            <TableHead scope="col">{t('fields.recurrence')}</TableHead>
            <TableHead scope="col">{t('fields.endDate')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const isSaved = savedRowNos.has(row.rowNo);
            const isChecked = row.valid && !isSaved && !excludedRowNos.has(row.rowNo);
            return (
              <TableRow key={row.rowNo} data-testid="cash-forecast-import-preview-row">
                <TableCell className="w-12 p-1">
                  <div className="inline-flex min-h-11 min-w-11 items-center justify-center">
                    <Checkbox
                      checked={isChecked}
                      disabled={!row.valid || isSaved || isBusy}
                      aria-label={t('selectRowAria', { row: String(row.rowNo) })}
                      onCheckedChange={(checked) => onToggleRow(row.rowNo, checked === true)}
                    />
                  </div>
                </TableCell>
                <TableCell className="tabular-nums text-xs text-muted-foreground">{row.rowNo}</TableCell>
                <TableCell className="min-w-28 text-xs">
                  {isSaved ? (
                    <Badge variant="outline">{t('rowSaved')}</Badge>
                  ) : row.valid ? (
                    <Badge variant="secondary">{t('rowValid')}</Badge>
                  ) : (
                    <div className="space-y-0.5">
                      <Badge variant="destructive">{t('rowInvalid')}</Badge>
                      <p className="text-xs text-destructive">
                        {row.errors.map((err) => t(`rowErrors.${err}`)).join('; ')}
                      </p>
                    </div>
                  )}
                </TableCell>
                <TableCell className="max-w-48 break-words text-xs">{row.payload?.label ?? (row.rawLabel || '-')}</TableCell>
                <TableCell className="text-xs">{row.payload ? tItems(`direction.${row.payload.direction}`) : '-'}</TableCell>
                <TableCell className="text-xs">{row.payload ? tItems(`category.${row.payload.category}`) : '-'}</TableCell>
                <TableCell className="text-right tabular-nums text-xs">
                  {row.payload ? f.money(row.payload.amount, currency) : row.rawAmount || '-'}
                </TableCell>
                <TableCell className="whitespace-nowrap tabular-nums text-xs">
                  {row.payload ? f.date(row.payload.firstDate) : row.rawFirstDate || '-'}
                </TableCell>
                <TableCell className="text-xs">
                  {row.payload ? tItems(`recurrence.${row.payload.recurrence}`) : '-'}
                </TableCell>
                <TableCell className="whitespace-nowrap tabular-nums text-xs">
                  {row.payload ? (
                    row.payload.endDate ? (
                      f.date(row.payload.endDate)
                    ) : row.payload.recurrence !== 'once' ? (
                      <span className="text-muted-foreground">{t('noEndDate')}</span>
                    ) : (
                      '-'
                    )
                  ) : (
                    row.rawEndDate || '-'
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

export interface CashForecastImportDialogProps {
  legalEntityId: string;
  currency: string;
  currentItemCount: number;
  limit?: number | undefined;
  onClose: () => void;
}

export function CashForecastImportDialog({
  legalEntityId,
  currency,
  currentItemCount,
  limit = CASH_FORECAST_ITEMS_MAX,
  onClose,
}: CashForecastImportDialogProps) {
  const t = useTranslations('financeCashForecast.import');
  const tItems = useTranslations('financeCashForecast.items');
  const common = useTranslations('common');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fileParseSeqRef = useRef(0);

  const [fileName, setFileName] = useState<string | null>(null);
  const [fileError, setFileError] = useState<CashForecastImportFileError | null>(null);
  const [table, setTable] = useState<ParsedScheduleTable | null>(null);
  const [mapping, setMapping] = useState<CashForecastColumnMapping>(() => guessCashForecastColumnMapping([]));
  const [defaults, setDefaults] = useState<CashForecastImportDefaults>(DEFAULT_PREFS);
  const [excludedRowNos, setExcludedRowNos] = useState<ReadonlySet<number>>(() => new Set());
  const [savedRowNos, setSavedRowNos] = useState<ReadonlySet<number>>(() => new Set());
  const [aiStatus, setAiStatus] = useState<CashForecastImportColumnsProposal['ai'] | null>(null);
  const [aiAppliedCount, setAiAppliedCount] = useState<number>(0);
  const [saveSummary, setSaveSummary] = useState<{ saved: number; failed: number; firstError: string | null } | null>(null);
  const [savingProgress, setSavingProgress] = useState<{ done: number; total: number } | null>(null);
  const [parsingFile, setParsingFile] = useState(false);

  const remainingSlots = Math.max(0, limit - currentItemCount);
  const mappingComplete = hasRequiredImportMapping(mapping);

  const preview = useMemo(() => {
    if (!table || !mappingComplete) return null;
    return parseCashForecastImportRows(table, mapping, defaults, currency);
  }, [table, mapping, mappingComplete, defaults, currency]);

  const visibleRows = useMemo(() => (preview ? preview.rows.slice(0, PREVIEW_LIMIT) : []), [preview]);
  // Restrict selectable/saveable rows strictly to visible preview rows and never re-send already-saved rows on retry.
  const validRows = useMemo(
    () => visibleRows.filter((r) => r.valid && r.payload !== null && !savedRowNos.has(r.rowNo)),
    [visibleRows, savedRowNos],
  );
  const selectedRows = useMemo(
    () => validRows.filter((r) => !excludedRowNos.has(r.rowNo)),
    [validRows, excludedRowNos],
  );
  const exceedsCapacity = selectedRows.length > remainingSlots;
  const selectedTotals = useMemo(() => {
    let inflow = new Decimal(0);
    let outflow = new Decimal(0);
    for (const row of selectedRows) {
      if (!row.payload) continue;
      if (row.payload.direction === 'in') inflow = inflow.plus(row.payload.amount);
      else outflow = outflow.plus(row.payload.amount);
    }
    return { inflow: inflow.toFixed(), outflow: outflow.toFixed() };
  }, [selectedRows]);

  const suggestColumns = useMutation({
    mutationFn: async () => {
      if (!table) return { ai: 'none' as const, assignments: [] };
      const columns = buildMaskedImportColumns(table);
      return orpc.financeCashForecast.suggestImportColumns.call({
        legalEntityId,
        lang: locale,
        columns,
      });
    },
    onSuccess: (res) => {
      setAiStatus(res.ai);
      if (res.ai === 'used' && res.assignments.length > 0 && table) {
        setMapping((prev) => applyAiColumnAssignments(prev, res.assignments, table.headers.length));
        setAiAppliedCount(res.assignments.length);
        setExcludedRowNos(new Set());
      } else {
        setAiAppliedCount(0);
      }
    },
    onError: () => {
      setAiStatus('failed');
      setAiAppliedCount(0);
    },
  });

  const saveSelected = useMutation({
    mutationFn: async () => {
      const toSave = selectedRows.slice(0, remainingSlots);
      let saved = 0;
      let failed = 0;
      const newlySaved: number[] = [];
      let firstError: string | null = null;
      setSavingProgress({ done: 0, total: toSave.length });
      for (const row of toSave) {
        if (!row.payload) continue;
        try {
          await orpc.financeCashForecast.setItem.call({
            legalEntityId,
            label: row.payload.label,
            category: row.payload.category,
            direction: row.payload.direction,
            amount: row.payload.amount,
            firstDate: row.payload.firstDate,
            recurrence: row.payload.recurrence,
            endDate: row.payload.recurrence === 'once' ? null : row.payload.endDate,
          });
          saved += 1;
          newlySaved.push(row.rowNo);
        } catch (err: unknown) {
          failed += 1;
          if (firstError === null) firstError = errorMessage(err);
        }
        setSavingProgress({ done: saved + failed, total: toSave.length });
      }
      return { saved, failed, newlySaved, firstError };
    },
    onSuccess: async (res) => {
      setSavingProgress(null);
      if (res.newlySaved.length > 0) {
        setSavedRowNos((prev) => {
          const next = new Set(prev);
          for (const rowNo of res.newlySaved) next.add(rowNo);
          return next;
        });
      }
      if (res.saved > 0) {
        await invalidateCashForecastAfterImport();
      }
      if (res.failed === 0 && res.saved > 0) {
        toast(t('savedToast', { count: String(res.saved) }), 'success');
        onClose();
        return;
      }
      setSaveSummary({ saved: res.saved, failed: res.failed, firstError: res.firstError });
      if (res.saved > 0) toast(t('savedPartialToast', { saved: String(res.saved), failed: String(res.failed) }), 'success');
    },
    onError: () => {
      setSavingProgress(null);
    },
  });

  const isBusy = saveSelected.isPending || suggestColumns.isPending || parsingFile;

  const handleFileChange = async (file: File | undefined) => {
    const seq = ++fileParseSeqRef.current;
    setFileError(null);
    setAiStatus(null);
    setAiAppliedCount(0);
    setSaveSummary(null);
    setExcludedRowNos(new Set());
    setSavedRowNos(new Set());
    // Clear the previous preview immediately so Save can never submit stale rows under a newly picked file name.
    setTable(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (!file) {
      setFileName(null);
      setParsingFile(false);
      return;
    }
    setFileName(file.name);
    setParsingFile(true);
    try {
      const parsed = await parseScheduleFile(file);
      // Ignore stale async parse results when a newer file was chosen before this read finished.
      if (fileParseSeqRef.current !== seq) return;
      if (!parsed.ok) {
        setTable(null);
        setFileError(parsed.error);
        return;
      }
      setTable(parsed.table);
      setMapping(guessCashForecastColumnMapping(parsed.table.headers));
    } catch {
      if (fileParseSeqRef.current !== seq) return;
      setTable(null);
      setFileError(file.name.toLowerCase().endsWith('.xlsx') ? 'invalid_xlsx' : 'empty');
    } finally {
      if (fileParseSeqRef.current === seq) setParsingFile(false);
    }
  };

  const setColumnMapping = (field: CashForecastImportField, rawValue: string) => {
    const colIndex = rawValue === '' ? null : Number(rawValue);
    setMapping((prev) => ({ ...prev, [field]: Number.isInteger(colIndex) ? colIndex : null }));
    setExcludedRowNos(new Set());
    setSaveSummary(null);
  };

  const toggleRow = (rowNo: number, checked: boolean) => {
    setExcludedRowNos((prev) => {
      const next = new Set(prev);
      if (checked) next.delete(rowNo);
      else next.add(rowNo);
      return next;
    });
  };

  const toggleAllValid = (checked: boolean) => {
    if (checked) setExcludedRowNos(new Set());
    else setExcludedRowNos(new Set(validRows.map((r) => r.rowNo)));
  };

  const allValidChecked = validRows.length > 0 && selectedRows.length === validRows.length;

  return (
    <Dialog open onOpenChange={(open) => !open && !isBusy && onClose()}>
      <DialogContent closeLabel={common('close')} className="max-h-[90vh] max-w-4xl overflow-y-auto">
        <div className="space-y-4" data-testid="cash-forecast-import-dialog">
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('description')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-2 rounded-md border border-dashed p-3">
            <label htmlFor="cash-forecast-import-file" className="block text-sm font-medium text-foreground">
              {t('fileLabel')}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                id="cash-forecast-import-file"
                type="file"
                accept=".csv,.tsv,.txt,.xlsx,text/csv,text/tab-separated-values,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                disabled={isBusy}
                onChange={(e) => {
                  const picked = e.currentTarget.files?.[0];
                  void handleFileChange(picked);
                }}
                className="block w-full min-h-11 text-sm text-foreground file:mr-3 file:min-h-11 file:rounded-md file:border file:border-border file:bg-background file:px-3 file:py-2 file:text-xs file:font-medium file:text-foreground hover:file:bg-muted"
                data-testid="cash-forecast-import-file-input"
              />
            </div>
            <p className="text-xs text-subtle-foreground">{t('fileHint')}</p>
            <p className="text-xs text-muted-foreground">
              {t('capacityNote', { remaining: String(remainingSlots), limit: String(limit) })}
            </p>
            {fileName && !fileError && table && (
              <p className="text-xs font-medium text-foreground" data-testid="cash-forecast-import-file-summary">
                {t('fileLoaded', { name: fileName, rows: String(table.rows.length), cols: String(table.headers.length) })}
              </p>
            )}
            {table?.truncated && (
              <p className="text-xs text-warning" role="status">
                {t('fileTruncated')}
              </p>
            )}
            {fileError && (
              <p className="text-xs text-destructive" role="alert" data-testid="cash-forecast-import-file-error">
                {t(`fileErrors.${fileError}`)}
              </p>
            )}
          </div>

          {table && (
            <>
              <div className="space-y-3 rounded-md border p-3" data-testid="cash-forecast-import-mapping">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-sm font-semibold text-foreground">{t('mappingTitle')}</h4>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isBusy || table.headers.length < 2}
                    onClick={() => suggestColumns.mutate()}
                    className="min-h-11"
                    data-testid="cash-forecast-import-suggest-btn"
                  >
                    {suggestColumns.isPending ? common('processing') : t('suggestColumns')}
                  </Button>
                </div>
                <p className="text-xs text-subtle-foreground">{t('mappingHint')}</p>
                {aiStatus && (
                  <p className="text-xs text-muted-foreground" role="status" data-testid="cash-forecast-import-ai-status">
                    {aiStatus === 'used'
                      ? t('aiStatus.used', { count: String(aiAppliedCount) })
                      : t(`aiStatus.${aiStatus}`)}
                  </p>
                )}

                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {CASH_FORECAST_IMPORT_FIELDS.map((field) => {
                    const required = field === 'label' || field === 'amount' || field === 'firstDate';
                    const value = mapping[field];
                    return (
                      <Field key={field} label={required ? `${t(`fields.${field}`)} *` : t(`fields.${field}`)}>
                        {(control) => (
                          <NativeSelect
                            {...control}
                            value={value === null ? '' : String(value)}
                            disabled={isBusy}
                            onChange={(e) => setColumnMapping(field, e.target.value)}
                            data-testid={`cash-forecast-import-map-${field}`}
                          >
                            <NativeSelectOption value="">{t('unmapped')}</NativeSelectOption>
                            {table.headers.map((header, idx) => (
                              <NativeSelectOption key={`${field}-${idx}`} value={String(idx)}>
                                {`${idx + 1}. ${header}`}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </Field>
                    );
                  })}
                </div>

                <div className="grid gap-3 border-t pt-3 sm:grid-cols-3">
                  <Field label={t('defaults.direction')}>
                    {(control) => (
                      <NativeSelect
                        {...control}
                        value={defaults.direction}
                        disabled={isBusy}
                        onChange={(e) => setDefaults((d) => ({ ...d, direction: e.target.value as CashForecastEnteredDirection }))}
                      >
                        {CASH_FORECAST_ENTERED_DIRECTIONS.map((d) => (
                          <NativeSelectOption key={d} value={d}>
                            {tItems(`direction.${d}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    )}
                  </Field>
                  <Field label={t('defaults.category')}>
                    {(control) => (
                      <NativeSelect
                        {...control}
                        value={defaults.category}
                        disabled={isBusy}
                        onChange={(e) => setDefaults((d) => ({ ...d, category: e.target.value as CashForecastEnteredCategory }))}
                      >
                        {CASH_FORECAST_ENTERED_CATEGORIES.map((c) => (
                          <NativeSelectOption key={c} value={c}>
                            {tItems(`category.${c}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    )}
                  </Field>
                  <Field label={t('defaults.recurrence')}>
                    {(control) => (
                      <NativeSelect
                        {...control}
                        value={defaults.recurrence}
                        disabled={isBusy}
                        onChange={(e) => setDefaults((d) => ({ ...d, recurrence: e.target.value as CashForecastEnteredRecurrence }))}
                      >
                        {CASH_FORECAST_ENTERED_RECURRENCES.map((r) => (
                          <NativeSelectOption key={r} value={r}>
                            {tItems(`recurrence.${r}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    )}
                  </Field>
                </div>
              </div>

              {!mappingComplete && (
                <p className="text-xs text-warning" role="status" data-testid="cash-forecast-import-mapping-missing">
                  {t('missingRequired')}
                </p>
              )}

              {preview && (
                <div className="space-y-3" data-testid="cash-forecast-import-preview">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary">
                        {t('summaryValid', { count: String(preview.validCount) })}
                      </Badge>
                      {preview.invalidCount > 0 && (
                        <Badge variant="destructive" data-testid="cash-forecast-import-invalid-badge">
                          {t('summaryInvalid', { count: String(preview.invalidCount) })}
                        </Badge>
                      )}
                      <span className="text-muted-foreground">
                        {t('summarySelected', { count: String(selectedRows.length) })}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 tabular-nums text-muted-foreground">
                      <span>
                        {tItems('direction.in')}: <MoneyText className="font-medium text-success">{f.money(selectedTotals.inflow, currency)}</MoneyText>
                      </span>
                      <span>
                        {tItems('direction.out')}: <MoneyText className="font-medium text-foreground">{f.money(selectedTotals.outflow, currency)}</MoneyText>
                      </span>
                    </div>
                  </div>

                  {exceedsCapacity && (
                    <p className="text-xs text-warning" role="status" data-testid="cash-forecast-import-capacity-warning">
                      {t('exceedsCapacity', { selected: String(selectedRows.length), remaining: String(remainingSlots) })}
                    </p>
                  )}

                  <CashForecastImportPreviewTable
                    rows={visibleRows}
                    currency={currency}
                    validCount={validRows.length}
                    allValidChecked={allValidChecked}
                    isBusy={isBusy}
                    savedRowNos={savedRowNos}
                    excludedRowNos={excludedRowNos}
                    onToggleAllValid={toggleAllValid}
                    onToggleRow={toggleRow}
                  />
                  {preview.rows.length > PREVIEW_LIMIT && (
                    <p className="text-xs text-subtle-foreground">
                      {t('previewCapped', { shown: String(PREVIEW_LIMIT), total: String(preview.rows.length) })}
                    </p>
                  )}
                </div>
              )}
            </>
          )}

          {savingProgress && (
            <p className="text-xs text-muted-foreground" role="status">
              {t('savingProgress', { done: String(savingProgress.done), total: String(savingProgress.total) })}
            </p>
          )}
          {saveSummary && saveSummary.failed > 0 && (
            <ErrorText>
              {t('savedPartialError', {
                saved: String(saveSummary.saved),
                failed: String(saveSummary.failed),
                error: saveSummary.firstError ?? '',
              })}
            </ErrorText>
          )}
          <p className="text-xs text-muted-foreground">{t('overlapWarning')}</p>

          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" disabled={isBusy} onClick={onClose}>
              {common('cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              disabled={isBusy || !preview || selectedRows.length === 0 || remainingSlots === 0}
              onClick={() => saveSelected.mutate()}
              data-testid="cash-forecast-import-save-btn"
            >
              {saveSelected.isPending
                ? common('processing')
                : t('saveSelected', { count: String(Math.min(selectedRows.length, remainingSlots)) })}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
