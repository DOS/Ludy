// SPDX-License-Identifier: AGPL-3.0-only
// Inter-warehouse stock transfers, printable internal transfer slip, and coworker rebalancing suggestions (#7041, Refs #2525, #2499; Build 14c).
// Hidden when the legal entity has at most one active warehouse so single-warehouse SMEs see zero extra clutter.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  STOCK_TRANSFER_REVERSE_REASON_MAX,
  vietnamToday,
  type StockItem,
  type StockTransfer,
  type StockTransferSuggestionPair,
  type StockWarehouse,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { DataTable, Empty, ErrorText, LoadError, TableSkeleton } from './ui.tsx';

const NUM = 'text-right tabular-nums';
const POSITIVE_QTY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;

const refreshStock = () => queryClient.invalidateQueries({ queryKey: orpc.stock.key() });

function isPositiveQty(raw: string): boolean {
  const trimmed = raw.trim();
  return POSITIVE_QTY_RE.test(trimmed) && !/^0(?:\.0+)?$/.test(trimmed);
}

function TransferSlipPanel({ transfer, onClose }: { transfer: StockTransfer; onClose: () => void }) {
  const t = useTranslations('stock.transfers');
  const f = useFormat();
  return (
    <Card className="mb-4 block border-border bg-card p-6 print:border-0 print:p-0 print:shadow-none" data-testid="stock-transfer-slip">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 print:hidden">
        <h3 className="text-base font-medium text-foreground">{t('slipTitle')}</h3>
        <div className="flex gap-2">
          <Button className="min-h-11" size="sm" onClick={() => window.print()} data-testid="stock-transfer-slip-print">
            {t('printAction')}
          </Button>
          <Button className="min-h-11" variant="ghost" size="sm" onClick={onClose}>
            {t('closeSlip')}
          </Button>
        </div>
      </div>

      <div className="space-y-4 text-sm text-foreground">
        <div className="border-b border-border pb-3">
          <p className="font-semibold">{transfer.legalEntityName}</p>
          {transfer.legalEntityTaxCode && (
            <p className="text-xs text-subtle-foreground">
              {t('slipTaxCode')}: {transfer.legalEntityTaxCode}
            </p>
          )}
          <div className="mt-3 text-center">
            <h4 className="text-base font-bold">{t('slipTitle')}</h4>
            <p className="text-xs text-subtle-foreground">{t('slipSubtitle')}</p>
            <p className="mt-1 text-xs">
              {t('slipTransferNo')}: <strong>{transfer.transferNo}</strong> | {t('slipDate')}: <strong>{f.date(transfer.transferDate)}</strong>
            </p>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <p className="text-xs text-subtle-foreground">{t('slipFrom')}</p>
            <p className="font-medium">
              {transfer.fromWarehouseCode} - {transfer.fromWarehouseName}
            </p>
            {transfer.fromWarehouseAddress && <p className="text-xs text-subtle-foreground">{transfer.fromWarehouseAddress}</p>}
          </div>
          <div>
            <p className="text-xs text-subtle-foreground">{t('slipTo')}</p>
            <p className="font-medium">
              {transfer.toWarehouseCode} - {transfer.toWarehouseName}
            </p>
            {transfer.toWarehouseAddress && <p className="text-xs text-subtle-foreground">{transfer.toWarehouseAddress}</p>}
          </div>
        </div>

        {transfer.note && (
          <p className="text-xs">
            <span className="text-subtle-foreground">{t('slipNote')}:</span> {transfer.note}
          </p>
        )}

        <DataTable head={[t('slipLineNo'), t('slipCode'), t('slipItem'), t('slipUnit'), t('slipQuantity')]} numeric={[0, 4]}>
          {transfer.lines.map((line) => (
            <TableRow key={line.id}>
              <TableCell className={NUM}>{line.lineNo}</TableCell>
              <TableCell>{line.code}</TableCell>
              <TableCell>
                {line.name}
                {line.lotCode && (
                  <span className="ml-2 font-mono text-xs text-subtle-foreground">
                    [{line.lotCode}
                    {line.expiryDate ? ` / ${f.date(line.expiryDate)}` : ''}]
                  </span>
                )}
              </TableCell>
              <TableCell>{line.unit}</TableCell>
              <TableCell className={NUM}>{line.quantity}</TableCell>
            </TableRow>
          ))}
        </DataTable>

        <div className="grid grid-cols-2 gap-4 pt-6 text-center text-xs sm:grid-cols-4">
          <div>
            <p className="font-medium">{t('slipPreparer')}</p>
            <p className="text-subtle-foreground">{t('slipSignHint')}</p>
            <div className="h-14" />
          </div>
          <div>
            <p className="font-medium">{t('slipStorekeeperOut')}</p>
            <p className="text-subtle-foreground">{t('slipSignHint')}</p>
            <div className="h-14" />
          </div>
          <div>
            <p className="font-medium">{t('slipStorekeeperIn')}</p>
            <p className="text-subtle-foreground">{t('slipSignHint')}</p>
            <div className="h-14" />
          </div>
          <div>
            <p className="font-medium">{t('slipReceiver')}</p>
            <p className="text-subtle-foreground">{t('slipSignHint')}</p>
            <div className="h-14" />
          </div>
        </div>

        <p className="border-t border-border pt-3 text-xs text-subtle-foreground">{t('slipDecreeNote')}</p>
      </div>
    </Card>
  );
}

interface DraftLineRow {
  key: string;
  itemId: string;
  lotId: string;
  quantity: string;
}

export function StockTransfersSection({
  legalEntityId,
  ready,
  items,
  warehouses,
  canWrite,
  canReverse,
}: {
  legalEntityId: string | undefined;
  ready: boolean;
  items: readonly StockItem[];
  warehouses: readonly StockWarehouse[];
  canWrite: boolean;
  canReverse: boolean;
}) {
  const t = useTranslations('stock.transfers');
  const tl = useTranslations('stock.lots');
  const locale = useLocale();
  const f = useFormat();

  const persistedWarehouses = warehouses.filter((w): w is StockWarehouse & { id: string } => w.active && w.id !== null);
  const activeItems = items.filter((i) => i.active);
  const enabled = ready && persistedWarehouses.length > 1;

  const transfers = useQuery(
    orpc.stock.transfers.list.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
      enabled,
    }),
  );

  const suggestions = useQuery(
    orpc.stock.transfers.suggest.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        lang: locale === 'en' ? 'en' : 'vi',
      },
      enabled,
    }),
  );

  const [creating, setCreating] = useState(false);
  const [transferNo, setTransferNo] = useState('');
  const [transferDate, setTransferDate] = useState(() => vietnamToday());
  const [fromWarehouseId, setFromWarehouseId] = useState(() => persistedWarehouses[0]?.id ?? '');
  const [toWarehouseId, setToWarehouseId] = useState(() => persistedWarehouses[1]?.id ?? '');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<DraftLineRow[]>(() => [
    { key: 'line-1', itemId: activeItems[0]?.id ?? '', lotId: '', quantity: '' },
  ]);

  const hasTrackedItems = activeItems.some((i) => i.trackLots);
  const effectiveFromForLots = fromWarehouseId || persistedWarehouses[0]?.id || '';
  const sourceLots = useQuery({
    ...orpc.stock.lots.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(effectiveFromForLots ? { warehouseId: effectiveFromForLots } : {}),
        onlyPositive: true,
      },
    }),
    enabled: enabled && creating && hasTrackedItems,
  });

  const fefoLinePick = useMutation({
    mutationFn: (v: { key: string; itemId: string; quantity: string; warehouseId: string }) =>
      client.stock.lots
        .fefoPlan({ itemId: v.itemId, quantity: v.quantity, warehouseId: v.warehouseId })
        .then((plan) => ({ key: v.key, plan })),
    onSuccess: ({ key, plan }) => {
      const first = plan.allocations[0];
      if (first) {
        setLines((prev) => prev.map((r) => (r.key === key ? { ...r, lotId: first.lotId } : r)));
      }
    },
  });

  const [printing, setPrinting] = useState<StockTransfer | null>(null);
  const [reversingId, setReversingId] = useState<string | null>(null);
  const [reverseReason, setReverseReason] = useState('');

  const createDraft = useMutation({
    mutationFn: (payload: {
      legalEntityId?: string;
      transferNo?: string;
      transferDate: string;
      fromWarehouseId: string;
      toWarehouseId: string;
      note?: string;
      lines: Array<{ itemId: string; quantity: string; lotId?: string | null }>;
    }) => client.stock.transfers.create(payload),
    onSuccess: async () => {
      setCreating(false);
      setTransferNo('');
      setNote('');
      setLines([{ key: `line-${Date.now()}`, itemId: activeItems[0]?.id ?? '', lotId: '', quantity: '' }]);
      await refreshStock();
    },
  });

  const confirmTransfer = useMutation({
    mutationFn: (transferId: string) => client.stock.transfers.confirm({ transferId }),
    onSuccess: refreshStock,
  });

  const cancelTransfer = useMutation({
    mutationFn: (transferId: string) => client.stock.transfers.cancel({ transferId }),
    onSuccess: refreshStock,
  });

  const transferBusy = confirmTransfer.isPending || cancelTransfer.isPending;

  const reverseTransfer = useMutation({
    mutationFn: (v: { transferId: string; reason: string }) => client.stock.transfers.reverse(v),
    onSuccess: async () => {
      setReversingId(null);
      setReverseReason('');
      await refreshStock();
    },
  });

  if (persistedWarehouses.length <= 1) return null;

  const openNewForm = () => {
    setFromWarehouseId(persistedWarehouses[0]?.id ?? '');
    setToWarehouseId(persistedWarehouses[1]?.id ?? '');
    setTransferDate(vietnamToday());
    setTransferNo('');
    setNote('');
    setLines([{ key: `line-${Date.now()}`, itemId: activeItems[0]?.id ?? '', lotId: '', quantity: '' }]);
    setCreating(true);
  };

  const handleQuickDraft = (pair: StockTransferSuggestionPair) => {
    createDraft.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      transferDate: vietnamToday(),
      fromWarehouseId: pair.fromWarehouseId,
      toWarehouseId: pair.toWarehouseId,
      lines: [{ itemId: pair.itemId, quantity: pair.suggestedQuantity }],
    });
  };

  const effectiveFrom = fromWarehouseId || persistedWarehouses[0]?.id || '';
  const effectiveTo = toWarehouseId || persistedWarehouses[1]?.id || '';
  const validLines = lines.filter((l) => l.itemId !== '' && isPositiveQty(l.quantity));
  const distinctItems = new Set(validLines.map((l) => `${l.itemId}:${l.lotId}`));
  const formReady =
    effectiveFrom !== '' &&
    effectiveTo !== '' &&
    effectiveFrom !== effectiveTo &&
    validLines.length > 0 &&
    validLines.length === lines.length &&
    distinctItems.size === validLines.length;

  const list = transfers.data ?? [];
  const suggestData = suggestions.data;

  return (
    <section className="mt-8" aria-label={t('title')} data-testid="stock-transfers">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-sm text-subtle-foreground">{t('subtitle')}</p>
        </div>
        {canWrite && activeItems.length > 0 && (
          <Button className="min-h-11" size="sm" disabled={creating} onClick={openNewForm} data-testid="stock-transfer-new">
            {t('new')}
          </Button>
        )}
      </div>

      {/* Coworker rebalancing suggestions card (works 100% with AI off via deterministic fallback) */}
      <Card className="mb-4 block p-4" aria-live="polite" data-testid="stock-transfer-suggestions">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">{t('suggestTitle')}</h3>
          <Button
            className="min-h-11"
            variant="ghost"
            size="sm"
            disabled={suggestions.isFetching}
            onClick={() => suggestions.refetch()}
            data-testid="stock-transfer-suggest-refresh"
          >
            {t('suggestRefresh')}
          </Button>
        </div>
        {suggestions.isPending ? (
          <p className="mt-2 text-sm text-subtle-foreground">...</p>
        ) : suggestions.error ? (
          <LoadError error={suggestions.error} refetch={suggestions.refetch} isFetching={suggestions.isFetching} />
        ) : suggestData ? (
          <>
            <p className="mt-2 text-sm text-foreground">{suggestData.explanation}</p>
            {suggestData.suggestions.length > 0 && (
              <ul className="mt-3 space-y-2">
                {suggestData.suggestions.map((pair) => (
                  <li
                    key={`${pair.itemId}-${pair.fromWarehouseId}-${pair.toWarehouseId}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 text-sm"
                  >
                    <div>
                      <p className="font-medium text-foreground">
                        {pair.itemCode} - {pair.itemName}
                      </p>
                      <p className="text-xs text-subtle-foreground">
                        {t('suggestFromTo', {
                          from: pair.fromWarehouseName,
                          fromQty: pair.fromOnHand,
                          to: pair.toWarehouseName,
                          toQty: pair.toOnHand,
                          qty: pair.suggestedQuantity,
                          unit: pair.unit,
                        })}
                      </p>
                    </div>
                    {canWrite && (
                      <Button
                        className="min-h-11"
                        variant="outline"
                        size="sm"
                        loading={createDraft.isPending}
                        disabled={createDraft.isPending}
                        onClick={() => handleQuickDraft(pair)}
                        data-testid="stock-transfer-suggest-draft"
                      >
                        {t('suggestCreateDraft')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : null}
      </Card>

      {creating && (
        <Card className="mb-4 block p-4" data-testid="stock-transfer-form">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor="stock-transfer-no">{t('transferNo')}</Label>
              <Input
                id="stock-transfer-no"
                className="min-h-11"
                value={transferNo}
                maxLength={60}
                placeholder={t('transferNoPlaceholder')}
                onChange={(e) => setTransferNo(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="stock-transfer-date">{t('date')}</Label>
              <DateInput id="stock-transfer-date" inputClassName="min-h-11" className="w-44" value={transferDate} onChange={setTransferDate} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="stock-transfer-from">{t('fromWarehouse')}</Label>
              <NativeSelect
                id="stock-transfer-from"
                className="min-h-11"
                value={effectiveFrom}
                onChange={(e) => setFromWarehouseId(e.target.value)}
              >
                {persistedWarehouses.map((w) => (
                  <NativeSelectOption key={w.id} value={w.id}>
                    {w.code} - {w.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="stock-transfer-to">{t('toWarehouse')}</Label>
              <NativeSelect
                id="stock-transfer-to"
                className="min-h-11"
                value={effectiveTo}
                onChange={(e) => setToWarehouseId(e.target.value)}
              >
                {persistedWarehouses.map((w) => (
                  <NativeSelectOption key={w.id} value={w.id}>
                    {w.code} - {w.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="mt-3 space-y-1">
            <Label htmlFor="stock-transfer-note">{t('note')}</Label>
            <Input
              id="stock-transfer-note"
              className="min-h-11"
              value={note}
              maxLength={300}
              placeholder={t('notePlaceholder')}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          <div className="mt-4 space-y-2">
            {lines.map((line, index) => {
              const selectedItem = activeItems.find((i) => i.id === line.itemId);
              const isTracked = selectedItem?.trackLots === true;
              const itemLots = isTracked ? (sourceLots.data ?? []).filter((l) => l.itemId === line.itemId) : [];
              return (
                <div key={line.key} className="space-y-2 rounded-md border border-border/60 p-2">
                  <div className="grid items-end gap-2 sm:grid-cols-[1fr_10rem_auto]">
                    <div className="space-y-1">
                      <Label htmlFor={`stock-transfer-item-${index}`}>{t('item')}</Label>
                      <NativeSelect
                        id={`stock-transfer-item-${index}`}
                        className="min-h-11"
                        value={line.itemId}
                        onChange={(e) =>
                          setLines((prev) => prev.map((r) => (r.key === line.key ? { ...r, itemId: e.target.value, lotId: '' } : r)))
                        }
                      >
                        {activeItems.map((item) => (
                          <NativeSelectOption key={item.id} value={item.id}>
                            {item.code} - {item.name} ({item.unit})
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`stock-transfer-qty-${index}`}>{t('quantity')}</Label>
                      <Input
                        id={`stock-transfer-qty-${index}`}
                        className="min-h-11"
                        inputMode="decimal"
                        value={line.quantity}
                        onChange={(e) =>
                          setLines((prev) => prev.map((r) => (r.key === line.key ? { ...r, quantity: e.target.value } : r)))
                        }
                      />
                    </div>
                    <Button
                      className="min-h-11"
                      variant="ghost"
                      size="sm"
                      disabled={lines.length <= 1}
                      onClick={() => setLines((prev) => prev.filter((r) => r.key !== line.key))}
                    >
                      {t('removeLine')}
                    </Button>
                  </div>
                  {isTracked && (
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="min-w-[14rem] flex-1 space-y-1">
                        <Label htmlFor={`stock-transfer-lot-${index}`}>{tl('lotSelect')}</Label>
                        <NativeSelect
                          id={`stock-transfer-lot-${index}`}
                          className="min-h-11"
                          value={line.lotId}
                          onChange={(e) =>
                            setLines((prev) => prev.map((r) => (r.key === line.key ? { ...r, lotId: e.target.value } : r)))
                          }
                        >
                          <NativeSelectOption value="">{tl('lotSelectPlaceholder')}</NativeSelectOption>
                          {itemLots.map((lot) => (
                            <NativeSelectOption key={lot.id} value={lot.id}>
                              {lot.lotCode} ({lot.onHand} {lot.unit}
                              {lot.expiryDate ? `, ${f.date(lot.expiryDate)}` : ''})
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                      <Button
                        className="min-h-11"
                        variant="outline"
                        size="sm"
                        loading={fefoLinePick.isPending}
                        disabled={!isPositiveQty(line.quantity) || !effectiveFrom}
                        onClick={() =>
                          fefoLinePick.mutate({
                            key: line.key,
                            itemId: line.itemId,
                            quantity: line.quantity.trim(),
                            warehouseId: effectiveFrom,
                          })
                        }
                      >
                        {tl('fefoButton')}
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
            <Button
              className="min-h-11"
              variant="ghost"
              size="sm"
              onClick={() =>
                setLines((prev) => [...prev, { key: `line-${Date.now()}-${prev.length}`, itemId: activeItems[0]?.id ?? '', lotId: '', quantity: '' }])
              }
            >
              {t('addLine')}
            </Button>
          </div>

          {createDraft.error && <ErrorText>{errorMessage(createDraft.error)}</ErrorText>}

          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              className="min-h-11"
              loading={createDraft.isPending}
              disabled={!formReady || createDraft.isPending}
              onClick={(event) => {
                // Not a form: a half-typed day would otherwise be sent as the last whole one, so the block is asked first.
                const block = event.currentTarget.closest('[data-testid="stock-transfer-form"]');
                if (block && hasInvalidDate(block)) {
                  document.getElementById('stock-transfer-date')?.focus();
                  return;
                }
                createDraft.mutate({
                  ...(legalEntityId ? { legalEntityId } : {}),
                  ...(transferNo.trim() ? { transferNo: transferNo.trim() } : {}),
                  transferDate,
                  fromWarehouseId: effectiveFrom,
                  toWarehouseId: effectiveTo,
                  ...(note.trim() ? { note: note.trim() } : {}),
                  lines: validLines.map((l) => ({
                    itemId: l.itemId,
                    quantity: l.quantity.trim(),
                    ...(l.lotId ? { lotId: l.lotId } : {}),
                  })),
                });
              }}
              data-testid="stock-transfer-save"
            >
              {t('saveDraft')}
            </Button>
            <Button className="min-h-11" variant="ghost" onClick={() => setCreating(false)}>
              {t('cancelForm')}
            </Button>
          </div>
        </Card>
      )}

      {printing && <TransferSlipPanel transfer={printing} onClose={() => setPrinting(null)} />}

      {transfers.isPending ? (
        <TableSkeleton columns={6} />
      ) : transfers.error ? (
        <LoadError error={transfers.error} refetch={transfers.refetch} isFetching={transfers.isFetching} />
      ) : list.length === 0 ? (
        <Empty title={t('empty')} />
      ) : (
        <DataTable head={[t('transferNo'), t('date'), t('fromWarehouse'), t('toWarehouse'), t('item'), '']}>
          {list.map((tr) => {
            const statusLabel = tr.reversed ? t('status.reversed') : t(`status.${tr.status}`);
            const badgeVariant = tr.reversed ? 'secondary' : tr.status === 'confirmed' ? 'success' : 'secondary';
            return (
              <TableRow key={tr.id} data-testid="stock-transfer-row">
                <TableCell className="font-medium">
                  {tr.transferNo}
                  <Badge className="ml-2" variant={badgeVariant}>
                    {statusLabel}
                  </Badge>
                </TableCell>
                <TableCell className="tabular-nums">{f.date(tr.transferDate)}</TableCell>
                <TableCell>{tr.fromWarehouseName}</TableCell>
                <TableCell>{tr.toWarehouseName}</TableCell>
                <TableCell>
                  {tr.lines.map((l) => `${l.code} (${l.quantity} ${l.unit})`).join(', ')}
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex flex-wrap justify-end gap-1">
                    {tr.status === 'draft' && canWrite && (
                      <>
                        <ConfirmDialog
                          disabled={transferBusy}
                          title={t('confirmDialog.title', { transferNo: tr.transferNo })}
                          description={t('confirmDialog.description', {
                            transferNo: tr.transferNo,
                            from: tr.fromWarehouseName,
                            to: tr.toWarehouseName,
                          })}
                          confirm={t('confirmDialog.confirm')}
                          render={
                            <Button
                              type="button"
                              className="min-h-11"
                              variant="outline"
                              size="sm"
                              loading={confirmTransfer.isPending && confirmTransfer.variables === tr.id}
                              disabled={transferBusy}
                              data-testid="stock-transfer-confirm"
                            />
                          }
                          onConfirm={() => confirmTransfer.mutate(tr.id)}
                        >
                          {t('confirm')}
                        </ConfirmDialog>
                        <ConfirmDialog
                          destructive
                          disabled={transferBusy}
                          title={t('cancelDialog.title', { transferNo: tr.transferNo })}
                          description={t('cancelDialog.description', {
                            transferNo: tr.transferNo,
                            from: tr.fromWarehouseName,
                            to: tr.toWarehouseName,
                          })}
                          confirm={t('cancelDialog.confirm')}
                          cancel={t('cancelDialog.keep')}
                          render={
                            <Button
                              type="button"
                              className="min-h-11"
                              variant="ghost"
                              size="sm"
                              loading={cancelTransfer.isPending && cancelTransfer.variables === tr.id}
                              disabled={transferBusy}
                              data-testid="stock-transfer-cancel"
                            />
                          }
                          onConfirm={() => cancelTransfer.mutate(tr.id)}
                        >
                          {t('cancelDraft')}
                        </ConfirmDialog>
                      </>
                    )}
                    {tr.status === 'confirmed' && (
                      <>
                        <Button
                          className="min-h-11"
                          variant="ghost"
                          size="sm"
                          onClick={() => setPrinting(tr)}
                          data-testid="stock-transfer-print"
                        >
                          {t('printSlip')}
                        </Button>
                        {canReverse && !tr.reversed && (
                          reversingId === tr.id ? (
                            <span className="inline-flex flex-wrap items-center gap-2">
                              <Label htmlFor={`stock-transfer-reverse-reason-${tr.id}`} className="sr-only">
                                {t('reverseReason')}
                              </Label>
                              <Input
                                id={`stock-transfer-reverse-reason-${tr.id}`}
                                className="min-h-11 w-48"
                                maxLength={STOCK_TRANSFER_REVERSE_REASON_MAX}
                                placeholder={t('reverseReasonPlaceholder')}
                                value={reverseReason}
                                onChange={(e) => setReverseReason(e.target.value)}
                                data-testid="stock-transfer-reverse-reason"
                              />
                              <Button
                                className="min-h-11"
                                variant="destructive"
                                size="sm"
                                loading={reverseTransfer.isPending && reverseTransfer.variables?.transferId === tr.id}
                                disabled={reverseReason.trim() === '' || reverseTransfer.isPending}
                                onClick={() => reverseTransfer.mutate({ transferId: tr.id, reason: reverseReason.trim() })}
                                data-testid="stock-transfer-reverse-confirm"
                              >
                                {t('reverseConfirm')}
                              </Button>
                              <Button className="min-h-11" variant="ghost" size="sm" onClick={() => setReversingId(null)}>
                                {t('cancelForm')}
                              </Button>
                            </span>
                          ) : (
                            <Button
                              className="min-h-11"
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setReverseReason('');
                                setReversingId(tr.id);
                              }}
                              data-testid="stock-transfer-reverse"
                            >
                              {t('reverse')}
                            </Button>
                          )
                        )}
                      </>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      )}

      {confirmTransfer.error && <ErrorText>{errorMessage(confirmTransfer.error)}</ErrorText>}
      {cancelTransfer.error && <ErrorText>{errorMessage(cancelTransfer.error)}</ErrorText>}
      {reverseTransfer.error && <ErrorText>{errorMessage(reverseTransfer.error)}</ErrorText>}
    </section>
  );
}
