// SPDX-License-Identifier: AGPL-3.0-only
// Opening stock section on the Stock ("Hàng hóa") screen (#6762):
// - Shows the non-blocking reconciliation per stock account (152, 156, etc.) against the opening balance entry.
// - Lets owners and admins record opening stock once per legal entity (manual rows or 3-column .xlsx import) with zero journal entries.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  STOCK_OPENING_MAX_LINES,
  vietnamToday,
  zStockOpeningQuantity,
  type StockItem,
  type StockWarehouse,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { DataTable, ErrorText, FieldError, LoadError, fieldControl } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { buildStockOpeningTemplate, parseStockOpeningSheet } from '../lib/stock-opening.ts';
import { parseUnitCostInput, tidyUnitCostInput, unitCostText } from '../lib/stock-unit-cost.ts';
import { XlsxError, readFirstSheet } from '../lib/xlsx.ts';

const NUM = 'text-right tabular-nums';

interface DraftRow {
  key: string;
  itemId: string;
  quantity: string;
  unitCost: string;
  // Set when the person has left the unit cost field once, so a half-typed amount is not called wrong while they type.
  costBlurred?: boolean;
}

const newRow = (): DraftRow => ({ key: crypto.randomUUID(), itemId: '', quantity: '', unitCost: '' });

function lineTotal(quantity: string, unitCost: string): string | null {
  const q = quantity.trim();
  // The unit cost is read as a person types an amount (32.832.000, 20,5): the decimal string is what is multiplied and sent (DESIGN.md 4.2).
  const c = parseUnitCostInput(unitCost);
  if (!zStockOpeningQuantity.safeParse(q).success || c === null) return null;
  const val = money(q).times(money(c)).toDecimalPlaces(4);
  return val.greaterThan(0) ? val.toFixed() : null;
}

export function StockOpeningPanel({
  legalEntityId,
  ready,
  items,
  warehouses = [],
  canRecord,
}: {
  legalEntityId: string | undefined;
  ready: boolean;
  items: readonly StockItem[];
  warehouses?: readonly StockWarehouse[];
  canRecord: boolean;
}) {
  const t = useTranslations('stock.opening');
  const tw = useTranslations('stock.warehouses');
  const f = useFormat();
  const [warehouseId, setWarehouseId] = useState('');
  const activeWarehouseId = warehouses.length > 1 && warehouseId !== '' ? warehouseId : undefined;
  const check = useQuery({
    ...orpc.stock.opening.check.queryOptions({ input: { legalEntityId, ...(activeWarehouseId ? { warehouseId: activeWarehouseId } : {}) } }),
    enabled: ready,
  });

  const [open, setOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [openingDate, setOpeningDate] = useState('');
  const [rows, setRows] = useState<DraftRow[]>([newRow()]);
  const [importError, setImportError] = useState<string | null>(null);
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const fileRef = useRef<HTMLInputElement>(null);

  const eligibleItems = items.filter(
    (item) => item.active && item.moves === 0 && (legalEntityId === undefined || item.legalEntityId === legalEntityId),
  );

  const effectiveDate = openingDate || check.data?.openingBalanceDate || vietnamToday();

  const record = useMutation({
    mutationFn: () =>
      client.stock.opening.record({
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(activeWarehouseId ? { warehouseId: activeWarehouseId } : {}),
        openingDate: effectiveDate,
        idempotencyKey,
        lines: rows
          .filter((r) => r.itemId !== '' || r.quantity.trim() !== '' || r.unitCost.trim() !== '')
          .map((r) => ({ itemId: r.itemId, quantity: r.quantity.trim(), unitCost: parseUnitCostInput(r.unitCost) ?? r.unitCost.trim() })),
      }),
    onSuccess: async () => {
      setConfirmOpen(false);
      setOpen(false);
      setRows([newRow()]);
      setImportError(null);
      setImportWarnings([]);
      setIdempotencyKey(crypto.randomUUID());
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.stock.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.financeInventoryHealth.workbench.key() }),
      ]);
    },
  });

  const resetDraftKey = () => setIdempotencyKey(crypto.randomUUID());

  const updateRow = (key: string, patch: Partial<DraftRow>) => {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
    resetDraftKey();
  };

  const removeRow = (key: string) => {
    setRows((prev) => {
      const next = prev.filter((r) => r.key !== key);
      return next.length > 0 ? next : [newRow()];
    });
    resetDraftKey();
  };

  const downloadTemplate = () => {
    const bytes = buildStockOpeningTemplate(eligibleItems);
    const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'ton-kho-dau-ky-mau.xlsx';
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setImportError(null);
    setImportWarnings([]);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const sheet = await readFirstSheet(bytes, { refuseMacros: true, refuseFormulas: true });
      const parsed = parseStockOpeningSheet(sheet);
      if (!parsed.ok) {
        setImportError(parsed.problem === 'too_many' ? t('importTooMany', { max: STOCK_OPENING_MAX_LINES }) : t('importEmpty'));
        return;
      }
      const byCode = new Map(eligibleItems.map((i) => [i.code.toLowerCase(), i]));
      const allByCode = new Map(
        items
          .filter((i) => legalEntityId === undefined || i.legalEntityId === legalEntityId)
          .map((i) => [i.code.toLowerCase(), i]),
      );
      const imported: DraftRow[] = [];
      const warnings: string[] = [];
      const seenCodes = new Set<string>();
      for (const row of parsed.rows) {
        const lower = row.code.toLowerCase();
        if (lower === '') {
          warnings.push(t('importMissingCode', { row: row.rowNo }));
          continue;
        }
        if (seenCodes.has(lower)) {
          warnings.push(t('importDuplicateCode', { row: row.rowNo, code: row.code }));
          continue;
        }
        const eligible = byCode.get(lower);
        if (!eligible) {
          const existing = allByCode.get(lower);
          if (existing && existing.moves > 0) {
            warnings.push(t('importHasMoves', { row: row.rowNo, code: row.code }));
          } else if (existing && !existing.active) {
            warnings.push(t('importInactive', { row: row.rowNo, code: row.code }));
          } else {
            warnings.push(t('importUnknownCode', { row: row.rowNo, code: row.code }));
          }
          continue;
        }
        seenCodes.add(lower);
        imported.push({
          key: crypto.randomUUID(),
          itemId: eligible.id,
          quantity: row.quantity,
          // A number cell of the sheet is a canonical decimal ("12.345" is twelve and a fraction), not typed text: it is written so that reading it back gives the same value, and a cell that is no unit cost shows its error at once.
          unitCost: unitCostText(row.unitCost),
          costBlurred: true,
        });
      }
      if (imported.length === 0) {
        setImportError(t('importNoValidRows'));
        setImportWarnings(warnings);
        return;
      }
      setRows(imported);
      setImportWarnings(warnings);
      resetDraftKey();
    } catch (error) {
      if (error instanceof XlsxError) {
        if (error.reason === 'too_large') setImportError(t('importTooLarge'));
        else if (error.reason === 'macro') setImportError(t('importMacro'));
        else if (error.reason === 'formula') setImportError(t('importFormula'));
        else setImportError(t('importInvalidFile'));
      } else {
        setImportError(t('importInvalidFile'));
      }
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  if (check.isPending) return null;
  if (check.error) {
    return (
      <section className="mb-8" aria-label={t('title')} data-testid="stock-opening">
        <LoadError error={check.error} refetch={check.refetch} isFetching={check.isFetching} />
      </section>
    );
  }

  const data = check.data;
  const nonEmptyRows = rows.filter((r) => r.itemId !== '' || r.quantity.trim() !== '' || r.unitCost.trim() !== '');
  const seenIds = new Set<string>();
  let hasDuplicate = false;
  for (const r of nonEmptyRows) {
    if (r.itemId !== '') {
      if (seenIds.has(r.itemId)) hasDuplicate = true;
      seenIds.add(r.itemId);
    }
  }
  const allValid =
    nonEmptyRows.length > 0 &&
    !hasDuplicate &&
    nonEmptyRows.every((r) => r.itemId !== '' && lineTotal(r.quantity, r.unitCost) !== null);
  const draftTotal = nonEmptyRows.reduce((sum, r) => {
    const val = lineTotal(r.quantity, r.unitCost);
    return val ? sum.plus(money(val)) : sum;
  }, money(0));

  const hasDifference = data.accounts.some((a) => !money(a.difference).isZero());

  return (
    <section className="mb-8" aria-label={t('title')} data-testid="stock-opening">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-1.5">
            <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
            <InfoPopover label={t('title')} side="bottom" align="start">
              {t('hintInfo')}
            </InfoPopover>
          </div>
          <p className="text-sm text-subtle-foreground">{t('hint')}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          {warehouses.length > 1 && (
            <div className="space-y-1">
              <Label htmlFor="stock-opening-warehouse">{tw('filterLabel')}</Label>
              <NativeSelect
                id="stock-opening-warehouse"
                className="min-h-11"
                value={warehouseId}
                onChange={(e) => {
                  setWarehouseId(e.target.value);
                  resetDraftKey();
                }}
                data-testid="stock-opening-warehouse"
              >
                <NativeSelectOption value="">{tw('selectWarehouse')}</NativeSelectOption>
                {warehouses.map((w) =>
                  w.id ? (
                    <NativeSelectOption key={w.id} value={w.id}>
                      {w.code} - {w.name}
                    </NativeSelectOption>
                  ) : null,
                )}
              </NativeSelect>
            </div>
          )}
          {canRecord && !data.recorded && !open && (
            <Button
              className="min-h-11"
              variant="outline"
              disabled={eligibleItems.length === 0}
              onClick={() => setOpen(true)}
              data-testid="stock-opening-open"
            >
              {t('enterButton')}
            </Button>
          )}
        </div>
      </div>

      {data.recorded && (
        <Card className="mb-4 block p-4" data-testid="stock-opening-summary">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge variant="secondary">{t('recordedBadge')}</Badge>
            <span>
              {t('summaryLine', {
                date: data.openingDate ? f.date(data.openingDate) : '',
                count: data.itemCount,
                total: f.money(data.totalStockValue, 'VND'),
              })}
            </span>
          </div>
          {!data.hasOpeningBalance && (
            <p className="mt-2 text-xs text-subtle-foreground">{t('noOpeningBalanceHint')}</p>
          )}
        </Card>
      )}

      {data.accounts.length > 0 && (
        <div className="mb-4" data-testid="stock-opening-reconciliation">
          {hasDifference && (
            <Alert className="mb-3" data-testid="stock-opening-diff-alert">
              <AlertDescription>{t('diffWarning')}</AlertDescription>
            </Alert>
          )}
          <DataTable
            head={[t('accountCode'), t('stockTotal'), t('openingBalanceTotal'), t('difference')]}
            numeric={[1, 2, 3]}
            stacked
          >
            {data.accounts.map((acc) => {
              const diff = money(acc.difference);
              return (
                <TableRow key={acc.accountCode} data-testid="stock-opening-account-row">
                  <TableCell data-label={t('accountCode')}>{acc.accountCode}</TableCell>
                  <TableCell data-label={t('stockTotal')} className={NUM}>
                    {f.money(acc.stockValue, 'VND')}
                  </TableCell>
                  <TableCell data-label={t('openingBalanceTotal')} className={NUM}>
                    {f.money(acc.openingBalance, 'VND')}
                  </TableCell>
                  <TableCell data-label={t('difference')} className={NUM}>
                    {diff.isZero() ? (
                      <Badge variant="secondary">{t('matched')}</Badge>
                    ) : (
                      <span className="font-medium text-foreground">{f.money(acc.difference, 'VND')}</span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </DataTable>
        </div>
      )}

      {canRecord && !data.recorded && eligibleItems.length === 0 && (
        <p className="text-sm text-subtle-foreground">{t('noEligibleItems')}</p>
      )}

      {canRecord && !data.recorded && open && (
        <Card className="block p-4" data-testid="stock-opening-form">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1">
                <Label htmlFor="stock-opening-date">{t('openingDate')}</Label>
                <DateInput
                  id="stock-opening-date"
                  inputClassName="min-h-11"
                  className="w-44"
                  value={effectiveDate}
                  onChange={(value) => {
                    setOpeningDate(value);
                    resetDraftKey();
                  }}
                />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" className="min-h-11" onClick={downloadTemplate} data-testid="stock-opening-template">
                {t('downloadTemplate')}
              </Button>
              <input
                ref={fileRef}
                type="file"
                accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                className="sr-only"
                aria-label={t('importXlsx')}
                onChange={(e) => void handleFile(e.target.files?.[0])}
                data-testid="stock-opening-file"
              />
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => fileRef.current?.click()}
                data-testid="stock-opening-import"
              >
                {t('importXlsx')}
              </Button>
            </div>
          </div>

          <p className="mt-2 text-xs text-subtle-foreground">{t('xlsxHint')}</p>

          {importError && <ErrorText>{importError}</ErrorText>}
          {importWarnings.length > 0 && (
            <Alert className="mt-3" data-testid="stock-opening-import-warnings">
              <AlertDescription>
                <p className="font-medium">{t('importWarningsTitle')}</p>
                <ul className="mt-1 list-disc pl-5 text-xs">
                  {importWarnings.slice(0, 10).map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          <div className="mt-4">
            <DataTable head={[t('item'), t('quantity'), t('unitCost'), t('lineValue'), '']} numeric={[1, 2, 3]} stacked>
              {rows.map((row) => {
                const val = lineTotal(row.quantity, row.unitCost);
                // Wrong only after the person has left the field once; empty is not wrong, the row is just not ready.
                const costError = row.costBlurred === true && row.unitCost.trim() !== '' && parseUnitCostInput(row.unitCost) === null;
                return (
                  <TableRow key={row.key} data-testid="stock-opening-draft-row">
                    <TableCell data-label={t('item')}>
                      <NativeSelect
                        aria-label={t('item')}
                        className="min-h-11"
                        value={row.itemId}
                        onChange={(e) => updateRow(row.key, { itemId: e.target.value })}
                      >
                        <NativeSelectOption value="">{t('pickItem')}</NativeSelectOption>
                        {eligibleItems.map((item) => (
                          <NativeSelectOption key={item.id} value={item.id}>
                            {item.code} - {item.name} ({item.unit})
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </TableCell>
                    <TableCell data-label={t('quantity')}>
                      <Input
                        aria-label={t('quantity')}
                        className="min-h-11 text-right tabular-nums"
                        inputMode="decimal"
                        placeholder="0"
                        value={row.quantity}
                        onChange={(e) => updateRow(row.key, { quantity: e.target.value })}
                      />
                    </TableCell>
                    <TableCell data-label={t('unitCost')}>
                      <Input
                        {...fieldControl(`stock-opening-cost-${row.key}`, { error: costError })}
                        aria-label={t('unitCost')}
                        className="min-h-11 text-right tabular-nums"
                        inputMode="decimal"
                        placeholder="0"
                        value={row.unitCost}
                        onChange={(e) => updateRow(row.key, { unitCost: e.target.value })}
                        // Not through updateRow: leaving the field changes how the cost is written, not what it is, so the draft keeps its idempotency key.
                        onBlur={() => setRows((prev) => prev.map((r) => (r.key === row.key ? { ...r, unitCost: tidyUnitCostInput(r.unitCost), costBlurred: true } : r)))}
                      />
                      <FieldError id={`stock-opening-cost-${row.key}`}>{costError ? t('unitCostInvalid') : null}</FieldError>
                    </TableCell>
                    <TableCell data-label={t('lineValue')} className={NUM}>
                      {val ? f.money(val, 'VND') : '-'}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        type="button"
                        variant="ghost"
                        className="min-h-11"
                        onClick={() => removeRow(row.key)}
                      >
                        {t('removeRow')}
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={() => setRows((prev) => [...prev, newRow()])}
              data-testid="stock-opening-add-row"
            >
              {t('addRow')}
            </Button>
            <div className="text-sm font-medium tabular-nums text-foreground">
              {t('draftTotal', { total: f.money(draftTotal.toFixed(), 'VND') })}
            </div>
          </div>

          {hasDuplicate && <ErrorText>{t('duplicateItemError')}</ErrorText>}
          {record.error && <ErrorText>{errorMessage(record.error)}</ErrorText>}

          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              type="button"
              className="min-h-11"
              loading={record.isPending}
              disabled={!allValid || record.isPending}
              onClick={(event) => {
                // Not a form: a half-typed opening day would otherwise be sent as the last whole one, so the block is asked first.
                const block = event.currentTarget.closest('[data-testid="stock-opening-form"]');
                if (block && hasInvalidDate(block)) {
                  document.getElementById('stock-opening-date')?.focus();
                  return;
                }
                setConfirmOpen(true);
              }}
              data-testid="stock-opening-submit"
            >
              {t('submit')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              disabled={record.isPending}
              onClick={() => {
                setConfirmOpen(false);
                setOpen(false);
                setImportError(null);
                setImportWarnings([]);
              }}
            >
              {t('cancel')}
            </Button>
          </div>
          <ConfirmDialog
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            title={t('submitConfirm.title')}
            description={t('submitConfirm.description', {
              date: f.date(effectiveDate),
              count: nonEmptyRows.length,
              total: f.money(draftTotal.toFixed(), 'VND'),
            })}
            confirm={t('submitConfirm.confirm')}
            onConfirm={() => {
              setConfirmOpen(false);
              if (!record.isPending) record.mutate();
            }}
          />
        </Card>
      )}
    </section>
  );
}
