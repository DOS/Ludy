// SPDX-License-Identifier: AGPL-3.0-only
// AI-drafted opening invoice breakdown panel (#6907, Refs #6898).
// Shown to owners and admins on the Opening Balance screen when an opening entry is in force:
// - Select a 131 (receivable) or 331 (payable) party line from the in-force opening entry.
// - Paste a debt statement or pick a .csv/.xlsx file (parsed client-side via readFirstSheet / File.text).
// - Ask the finance coworker ({finance}) to draft candidate invoice rows via openingInvoice.draftFromStatement (finance.opening_invoice.draft_source + out-of-transaction AI call, zero DB writes).
// - Review, add, edit, or remove rows in an editable table with live Decimal totals vs the opening line, then explicitly click Save
//   to persist through the audited finance.opening_invoice.replace (R2) command.
// - Works cleanly when AI is off or over budget: shows an inline notice and keeps manual row entry and saving fully available.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  OPENING_INVOICES_MAX_PER_LINE,
  OPENING_INVOICE_STATEMENT_TEXT_MAX,
  type OpeningInvoiceDraftFromStatementResult,
  type OpeningInvoiceDraftWarning,
  type OpeningInvoiceLine,
  type OpeningInvoiceListResult,
  type OpeningInvoiceRow,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton, useAiBlock } from './ai-action-button.tsx';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput } from './date-input.tsx';
import { useChosenEntity } from './entity-switcher.tsx';
import { DataTable, ErrorText, LoadError, Notice, RowsSkeleton } from './ui.tsx';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { MAX_XLSX_BYTES, readFirstSheet, XlsxError, type SheetRows } from '../lib/xlsx.ts';

export interface EditableOpeningInvoiceRow {
  key: string;
  invoiceNumber: string;
  issueDate: string;
  dueDate: string;
  amount: string;
}

const DECIMAL_AMOUNT_RE = /^\d{1,16}(?:\.\d+)?$/;

export function openingInvoiceMinorUnits(bookCurrency: string): number {
  const code = bookCurrency.trim().toUpperCase();
  if (code === '') return 0;
  return CURRENCY_MINOR_UNITS[code] ?? 2;
}

export function isValidOpeningInvoiceAmount(raw: string, bookCurrency: string): boolean {
  const trimmed = raw.trim();
  if (!DECIMAL_AMOUNT_RE.test(trimmed)) return false;
  const units = openingInvoiceMinorUnits(bookCurrency);
  const dot = trimmed.indexOf('.');
  if (dot !== -1) {
    if (units === 0) return false;
    const frac = trimmed.slice(dot + 1);
    if (frac.length > units) return false;
  }
  const value = new Decimal(trimmed);
  return value.isFinite() && value.greaterThan(0);
}

export function sanitizeOpeningInvoiceAmountInput(raw: string, bookCurrency: string): string {
  const units = openingInvoiceMinorUnits(bookCurrency);
  if (units === 0) return raw.replace(/[^\d]/g, '').slice(0, 16);
  // Keep commas and repeated dots intact so locale-grouped text ("1250,50" or "1.250.000") fails validation instead of silently changing magnitude.
  const cleaned = raw.replace(/[^\d.,]/g, '');
  if (cleaned.includes(',') || cleaned.indexOf('.') !== cleaned.lastIndexOf('.')) {
    return cleaned.slice(0, 22);
  }
  const dot = cleaned.indexOf('.');
  if (dot === -1) return cleaned.slice(0, 16);
  const intPart = cleaned.slice(0, dot).slice(0, 16);
  const fracPart = cleaned.slice(dot + 1).slice(0, units);
  return `${intPart}.${fracPart}`;
}

function canonicalDecimal(value: InstanceType<typeof Decimal>): string {
  const fixed = value.toFixed();
  const normalized = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  return normalized === '-0' ? '0' : normalized;
}

/** Convert a readFirstSheet() map into tab-separated text lines, bounded to OPENING_INVOICE_STATEMENT_TEXT_MAX chars. */
export function sheetRowsToTsv(sheet: SheetRows): string {
  const rowNumbers = [...sheet.keys()].sort((a, b) => a - b);
  const lines: string[] = [];
  let length = 0;
  for (const rowNo of rowNumbers) {
    const cells = sheet.get(rowNo);
    if (!cells || cells.size === 0) continue;
    const maxCol = Math.max(...cells.keys());
    const cols: string[] = [];
    for (let c = 0; c <= maxCol; c++) {
      const cell = cells.get(c);
      if (!cell) {
        cols.push('');
      } else {
        const val = cell.kind === 'number' && cell.pad !== undefined ? cell.value.padStart(cell.pad, '0') : cell.value;
        cols.push(val.replace(/[\r\n\t]+/g, ' ').trim());
      }
    }
    const line = cols.join('\t').trimEnd();
    if (line === '') continue;
    const added = (lines.length > 0 ? 1 : 0) + line.length;
    if (length + added > OPENING_INVOICE_STATEMENT_TEXT_MAX) break;
    lines.push(line);
    length += added;
  }
  return lines.join('\n');
}

function lineKey(line: Pick<OpeningInvoiceLine, 'accountCode' | 'partyId'>): string {
  return `${line.accountCode}::${line.partyId}`;
}

function toEditableRows(rows: readonly OpeningInvoiceRow[], nextKey: () => string): EditableOpeningInvoiceRow[] {
  return rows.map((row) => ({
    key: nextKey(),
    invoiceNumber: row.invoiceNumber,
    issueDate: row.issueDate,
    dueDate: row.dueDate ?? '',
    amount: row.amount,
  }));
}

function hasInvalidManualRow(rows: readonly EditableOpeningInvoiceRow[], openingDate: string, bookCurrency: string): boolean {
  const seen = new Set<string>();
  for (const r of rows) {
    const inv = r.invoiceNumber.trim();
    if (inv === '' || inv.length > 50) return true;
    const key = inv.toLocaleLowerCase('vi');
    if (seen.has(key)) return true;
    seen.add(key);

    const issue = r.issueDate.trim();
    if (issue === '' || issue > openingDate) return true;

    const due = r.dueDate.trim();
    if (due !== '' && due < issue) return true;

    if (!isValidOpeningInvoiceAmount(r.amount, bookCurrency)) return true;
  }
  return false;
}

function computeDraftSum(
  rows: readonly EditableOpeningInvoiceRow[],
  bookCurrency: string,
): { sum: InstanceType<typeof Decimal>; invalidAmountCount: number } {
  let sum = new Decimal(0);
  let invalidAmountCount = 0;
  for (const row of rows) {
    const cleaned = row.amount.trim();
    if (cleaned === '') continue;
    if (!isValidOpeningInvoiceAmount(cleaned, bookCurrency)) {
      invalidAmountCount++;
      continue;
    }
    sum = sum.plus(new Decimal(cleaned));
  }
  return { sum, invalidAmountCount };
}

export interface OpeningInvoiceDraftPanelViewProps {
  list: OpeningInvoiceListResult;
  aiBlock: { kind: 'off' | 'budgetStop' | null; reason: string | null };
  onDraft: (args: { partyId: string; accountCode: string; statementText: string }) => void;
  draftPending: boolean;
  draftResult: OpeningInvoiceDraftFromStatementResult | null;
  draftError: unknown;
  onSave: (args: { partyId: string; accountCode: string; invoices: OpeningInvoiceRow[] }) => void;
  savePending: boolean;
  saveSuccessCount: number | null;
  saveError: unknown;
  onResetFeedback: () => void;
  bookCurrency?: string | undefined;
  isGlobal?: boolean | undefined;
}

export function OpeningInvoiceDraftPanelView({
  list,
  aiBlock,
  onDraft,
  draftPending,
  draftResult,
  draftError,
  onSave,
  savePending,
  saveSuccessCount,
  saveError,
  onResetFeedback,
  bookCurrency,
  isGlobal = false,
}: OpeningInvoiceDraftPanelViewProps) {
  const t = useTranslations('openingInvoiceDraft');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const effectiveCurrency = (bookCurrency ?? orgCurrency).trim().toUpperCase() || 'VND';
  const minorUnits = openingInvoiceMinorUnits(effectiveCurrency);
  const arAccount = isGlobal ? '1100' : '131';
  const apAccount = isGlobal ? '2000' : '331';
  const baseId = useId();
  const lines = list.lines;
  const firstLine = lines[0];
  const [selectedKey, setSelectedKey] = useState<string>(() => (firstLine ? lineKey(firstLine) : ''));
  const selectedLine = lines.find((l) => lineKey(l) === selectedKey) ?? firstLine ?? null;

  const nextKeyRef = useRef(0);
  const nextRowKey = () => `opening-inv-row-${++nextKeyRef.current}`;

  const [statementText, setStatementText] = useState('');
  const [fileError, setFileError] = useState<string | null>(null);
  const [rows, setRows] = useState<EditableOpeningInvoiceRow[]>(() => {
    if (draftResult?.aiStatus === 'ok') return toEditableRows(draftResult.draftRows, nextRowKey);
    return selectedLine ? toEditableRows(selectedLine.invoices, nextRowKey) : [];
  });
  const lastDraftRef = useRef<OpeningInvoiceDraftFromStatementResult | null>(draftResult);

  // Sync newly returned AI draft rows into the editable table via effect (never setState during render).
  useEffect(() => {
    if (draftResult !== null && draftResult !== lastDraftRef.current) {
      lastDraftRef.current = draftResult;
      if (draftResult.aiStatus === 'ok') {
        setRows(toEditableRows(draftResult.draftRows, nextRowKey));
      }
    }
  }, [draftResult]);

  if (!list.openingEntry) return null;

  const handleSelectLine = (nextKey: string) => {
    setSelectedKey(nextKey);
    onResetFeedback();
    setFileError(null);
    const nextLine = lines.find((l) => lineKey(l) === nextKey);
    setRows(nextLine ? toEditableRows(nextLine.invoices, nextRowKey) : []);
  };

  const handleFilePick = async (picked: File | undefined) => {
    setFileError(null);
    if (!picked) return;
    const lower = picked.name.toLowerCase();
    try {
      if (lower.endsWith('.xlsx')) {
        const sheet = await readFirstSheet(new Uint8Array(await picked.arrayBuffer()));
        const text = sheetRowsToTsv(sheet);
        if (text === '') {
          setFileError(t('fileEmpty'));
          return;
        }
        setStatementText(text);
      } else {
        if (picked.size > MAX_XLSX_BYTES) {
          setFileError(t('fileTooLarge'));
          return;
        }
        const text = (await picked.text()).slice(0, OPENING_INVOICE_STATEMENT_TEXT_MAX).trim();
        if (text === '') {
          setFileError(t('fileEmpty'));
          return;
        }
        setStatementText(text);
      }
    } catch (error: unknown) {
      if (error instanceof XlsxError && error.reason === 'too_large') {
        setFileError(t('fileTooLarge'));
      } else {
        setFileError(t('fileReadError'));
      }
    }
  };

  const handleAddRow = () => {
    if (rows.length >= OPENING_INVOICES_MAX_PER_LINE) return;
    onResetFeedback();
    setRows((prev) => [
      ...prev,
      {
        key: nextRowKey(),
        invoiceNumber: '',
        issueDate: list.openingEntry?.entryDate ?? '',
        dueDate: '',
        amount: '',
      },
    ]);
  };

  const handleUpdateRow = (key: string, field: keyof Omit<EditableOpeningInvoiceRow, 'key'>, value: string) => {
    onResetFeedback();
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, [field]: value } : r)));
  };

  const handleRemoveRow = (key: string) => {
    onResetFeedback();
    setRows((prev) => prev.filter((r) => r.key !== key));
  };

  const { sum, invalidAmountCount } = computeDraftSum(rows, effectiveCurrency);
  const lineCap = selectedLine ? new Decimal(selectedLine.amount) : new Decimal(0);
  const remaining = lineCap.minus(sum);
  const exceedsLine = sum.greaterThan(lineCap);
  const hasIncompleteRow = hasInvalidManualRow(rows, list.openingEntry.entryDate, effectiveCurrency);

  const handleSave = () => {
    if (!selectedLine || exceedsLine || hasIncompleteRow || invalidAmountCount > 0) return;
    const invoices: OpeningInvoiceRow[] = rows.map((r) => ({
      invoiceNumber: r.invoiceNumber.trim(),
      issueDate: r.issueDate.trim(),
      dueDate: r.dueDate.trim() === '' ? null : r.dueDate.trim(),
      amount: canonicalDecimal(new Decimal(r.amount.trim())),
    }));
    onSave({
      partyId: selectedLine.partyId,
      accountCode: selectedLine.accountCode,
      invoices,
    });
  };

  const formatWarning = (w: OpeningInvoiceDraftWarning): string => {
    switch (w.code) {
      case 'ai_off':
        return t('warnings.aiOff');
      case 'budget_exceeded':
        return t('warnings.budgetExceeded');
      case 'ai_failed':
        return t('warnings.aiFailed');
      case 'parse_failed':
        return t('warnings.parseFailed');
      case 'issue_date_after_opening':
        return t('warnings.issueDateAfterOpening', { invoice: w.invoiceNumber ?? '' });
      case 'duplicate_invoice_number':
        return t('warnings.duplicateInvoiceNumber', { invoice: w.invoiceNumber ?? '' });
      case 'sum_exceeds_line':
        return t('warnings.sumExceedsLine');
      case 'too_many_rows':
        return t('warnings.tooManyRows', { max: OPENING_INVOICES_MAX_PER_LINE });
      case 'invalid_row':
      default:
        return t('warnings.invalidRow', { row: (w.rowIndex ?? 0) + 1 });
    }
  };

  const selectId = `${baseId}-line`;
  const statementId = `${baseId}-statement`;
  const fileInputId = `${baseId}-file`;

  return (
    <Card className="block p-4" data-testid="opening-invoice-draft-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium text-foreground">{t('title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('subtitle', { date: f.date(list.openingEntry.entryDate) })}
          </p>
        </div>
        <Badge variant="secondary">{t('humanApprovalBadge')}</Badge>
      </div>

      {lines.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">{t('noLines', { ar: arAccount, ap: apAccount })}</p>
      ) : (
        <div className="mt-4 space-y-4">
          <div className="space-y-1.5">
            <label htmlFor={selectId} className="block text-xs text-subtle-foreground">
              {t('selectLine', { ar: arAccount, ap: apAccount })}
            </label>
            <NativeSelect
              id={selectId}
              value={selectedLine ? lineKey(selectedLine) : ''}
              onChange={(e) => handleSelectLine(e.target.value)}
              className="w-full max-w-xl max-md:min-h-11 pointer-coarse:min-h-11"
            >
              {lines.map((line) => (
                <option key={lineKey(line)} value={lineKey(line)}>
                  {`${line.accountCode} · ${line.partyName} (${f.money(line.amount, effectiveCurrency)})`}
                </option>
              ))}
            </NativeSelect>
          </div>

          {aiBlock.kind !== null && (
            <div data-testid="opening-invoice-ai-off-notice">
              <Notice>
                {aiBlock.kind === 'budgetStop' ? t('aiBudgetNote') : t('aiOffNote')}
              </Notice>
            </div>
          )}

          <div className="space-y-2">
            <div className="flex flex-wrap items-end justify-between gap-2">
              <label htmlFor={statementId} className="text-xs text-subtle-foreground">
                {t('statementLabel')}
              </label>
              <label htmlFor={fileInputId} className="text-xs text-subtle-foreground">
                <span>{t('uploadFileLabel')}</span>
                <Input
                  id={fileInputId}
                  type="file"
                  accept=".csv,.tsv,.txt,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  onChange={(e) => void handleFilePick(e.target.files?.[0])}
                  className="mt-1 w-64 max-md:min-h-11 pointer-coarse:min-h-11"
                />
              </label>
            </div>
            <Textarea
              id={statementId}
              rows={5}
              value={statementText}
              onChange={(e) => setStatementText(e.target.value)}
              placeholder={isGlobal || minorUnits > 0 ? t('statementPlaceholderGlobal') : t('statementPlaceholder')}
              maxLength={OPENING_INVOICE_STATEMENT_TEXT_MAX}
            />
            {fileError && <ErrorText>{fileError}</ErrorText>}
            <div className="flex flex-wrap items-center gap-2">
              <AiActionButton
                type="button"
                aiModule="finance"
                blockedReason={aiBlock.reason}
                loading={draftPending}
                disabled={!selectedLine || statementText.trim() === '' || draftPending}
                onClick={() => {
                  if (!selectedLine || statementText.trim() === '') return;
                  onResetFeedback();
                  onDraft({
                    partyId: selectedLine.partyId,
                    accountCode: selectedLine.accountCode,
                    statementText: statementText.trim(),
                  });
                }}
                className="min-h-11"
                data-testid="opening-invoice-ask-ly-btn"
              >
                {t('askLyButton')}
              </AiActionButton>
              <Button
                type="button"
                variant="outline"
                onClick={handleAddRow}
                disabled={rows.length >= OPENING_INVOICES_MAX_PER_LINE}
                className="min-h-11"
                data-testid="opening-invoice-add-row-btn"
              >
                {t('addRowButton')}
              </Button>
            </div>
          </div>

          {draftError !== null && draftError !== undefined && <ErrorText>{errorMessage(draftError)}</ErrorText>}

          {draftResult && draftResult.warnings.length > 0 && (
            <Alert data-testid="opening-invoice-warnings">
              <AlertDescription>
                <p className="text-sm font-medium text-foreground">{t('warningsTitle')}</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                  {draftResult.warnings.map((w, idx) => (
                    <li key={`${w.code}-${w.rowIndex ?? idx}-${w.invoiceNumber ?? ''}`}>{formatWarning(w)}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          {selectedLine && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-4 text-sm">
                <span className="text-foreground">
                  {t('openingLineTotal', { amount: f.money(selectedLine.amount, effectiveCurrency) })}
                </span>
                <span className={exceedsLine ? 'font-medium text-destructive' : 'text-foreground'}>
                  {t('draftRowsTotal', { amount: f.money(canonicalDecimal(sum), effectiveCurrency) })}
                </span>
                <span className={exceedsLine ? 'text-destructive' : 'text-muted-foreground'}>
                  {exceedsLine
                    ? t('exceedsLineBy', { amount: f.money(canonicalDecimal(sum.minus(lineCap)), effectiveCurrency) })
                    : t('remainingUnallocated', { amount: f.money(canonicalDecimal(remaining), effectiveCurrency) })}
                </span>
              </div>

              {rows.length > 0 && (
                <DataTable
                  head={[
                    t('columns.invoiceNumber'),
                    t('columns.issueDate'),
                    t('columns.dueDate'),
                    t('columns.amount', { currency: effectiveCurrency }),
                    t('columns.actions'),
                  ]}
                >
                  {rows.map((row, idx) => (
                    <TableRow key={row.key} className="hover:bg-transparent">
                      <TableCell>
                        <Input
                          aria-label={t('rowInputAria.invoiceNumber', { row: idx + 1 })}
                          value={row.invoiceNumber}
                          maxLength={50}
                          onChange={(e) => handleUpdateRow(row.key, 'invoiceNumber', e.target.value)}
                          className="min-w-36 max-md:min-h-11 pointer-coarse:min-h-11"
                        />
                      </TableCell>
                      <TableCell>
                        <DateInput
                          aria-label={t('rowInputAria.issueDate', { row: idx + 1 })}
                          value={row.issueDate}
                          onChange={(next) => handleUpdateRow(row.key, 'issueDate', next)}
                          className="w-40"
                          inputClassName="max-md:min-h-11 pointer-coarse:min-h-11"
                        />
                      </TableCell>
                      <TableCell>
                        <DateInput
                          aria-label={t('rowInputAria.dueDate', { row: idx + 1 })}
                          value={row.dueDate}
                          onChange={(next) => handleUpdateRow(row.key, 'dueDate', next)}
                          className="w-40"
                          inputClassName="max-md:min-h-11 pointer-coarse:min-h-11"
                        />
                      </TableCell>
                      <TableCell>
                        <Input
                          aria-label={t('rowInputAria.amount', { row: idx + 1 })}
                          aria-invalid={(row.amount.trim() !== '' && !isValidOpeningInvoiceAmount(row.amount, effectiveCurrency)) || undefined}
                          inputMode={minorUnits > 0 ? 'decimal' : 'numeric'}
                          value={row.amount}
                          onChange={(e) => handleUpdateRow(row.key, 'amount', sanitizeOpeningInvoiceAmountInput(e.target.value, effectiveCurrency))}
                          className="w-36 text-right tabular-nums max-md:min-h-11 pointer-coarse:min-h-11"
                        />
                      </TableCell>
                      <TableCell>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => handleRemoveRow(row.key)}
                          className="min-h-11"
                          aria-label={t('removeRowAria', { row: idx + 1 })}
                        >
                          {t('removeRowButton')}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </DataTable>
              )}

              <div className="flex flex-wrap items-center gap-3">
                <ConfirmDialog
                  disabled={savePending || exceedsLine || hasIncompleteRow || invalidAmountCount > 0}
                  title={t('saveConfirmTitle')}
                  description={
                    rows.length === 0
                      ? t('saveConfirmClearDescription', {
                          account: selectedLine.accountCode,
                          party: selectedLine.partyName,
                        })
                      : t('saveConfirmDescription', {
                          count: rows.length,
                          total: f.money(canonicalDecimal(sum), effectiveCurrency),
                          account: selectedLine.accountCode,
                          party: selectedLine.partyName,
                        })
                  }
                  confirm={t('saveConfirmAction')}
                  destructive={rows.length === 0}
                  render={
                    <Button
                      type="button"
                      loading={savePending}
                      disabled={savePending || exceedsLine || hasIncompleteRow || invalidAmountCount > 0}
                      className="min-h-11"
                      data-testid="opening-invoice-save-btn"
                    />
                  }
                  onConfirm={handleSave}
                >
                  {t('saveButton')}
                </ConfirmDialog>
                {saveSuccessCount !== null && (
                  <Notice>{t('savedNotice', { count: saveSuccessCount })}</Notice>
                )}
              </div>
              {saveError !== null && saveError !== undefined && <ErrorText>{errorMessage(saveError)}</ErrorText>}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

export interface OpeningInvoiceDraftPanelProps {
  enabled?: boolean | undefined;
  isGlobal?: boolean | undefined;
  bookCurrency?: string | undefined;
}

export function OpeningInvoiceDraftPanel({
  enabled = true,
  isGlobal = false,
  bookCurrency,
}: OpeningInvoiceDraftPanelProps = {}) {
  const entity = useChosenEntity();
  const aiBlock = useAiBlock('finance', { enabled });
  const list = useQuery({
    ...orpc.openingInvoice.list.queryOptions({ input: entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {} }),
    enabled: enabled && entity.ready,
  });
  const draft = useMutation(orpc.openingInvoice.draftFromStatement.mutationOptions());
  const save = useMutation(
    orpc.openingInvoice.replace.mutationOptions({
      onSuccess: () => void queryClient.invalidateQueries(),
    }),
  );
  const resetDraft = draft.reset;
  const resetSave = save.reset;
  const prevEntityRef = useRef(entity.legalEntityId);
  useEffect(() => {
    if (prevEntityRef.current !== entity.legalEntityId) {
      prevEntityRef.current = entity.legalEntityId;
      resetDraft();
      resetSave();
    }
  }, [entity.legalEntityId, resetDraft, resetSave]);

  if (!enabled) return null;
  if (!entity.ready || list.isLoading) {
    return (
      <Card className="block p-4">
        <RowsSkeleton rows={3} />
      </Card>
    );
  }
  if (list.error) {
    return (
      <Card className="block p-4" data-testid="opening-invoice-draft-error">
        <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />
      </Card>
    );
  }
  if (!list.data?.openingEntry) return null;

  return (
    <OpeningInvoiceDraftPanelView
      key={entity.legalEntityId ?? ''}
      list={list.data}
      aiBlock={aiBlock}
      bookCurrency={bookCurrency}
      isGlobal={isGlobal}
      onDraft={(args) =>
        draft.mutate({
          ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
          ...args,
        })
      }
      draftPending={draft.isPending}
      draftResult={draft.data ?? null}
      draftError={draft.error ?? null}
      onSave={(args) =>
        save.mutate({
          ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
          ...args,
        })
      }
      savePending={save.isPending}
      saveSuccessCount={save.data ? save.data.count : null}
      saveError={save.error ?? null}
      onResetFeedback={() => {
        save.reset();
      }}
    />
  );
}
