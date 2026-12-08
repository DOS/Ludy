// SPDX-License-Identifier: AGPL-3.0-only
// Optional lot and expiry management, FEFO pick planner, manual lot move form, and expiry warning cards (#7042, Refs #2525, #2499; Build 14d).
// Zero friction for items with trackLots = false; full offline/AI-off fallback for expiry summaries.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  STOCK_EXPIRY_WARN_DAYS_MAX,
  vietnamToday,
  type StockItem,
  type StockLot,
  type StockLotFefoPlan,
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
import { DataTable, Empty, ErrorText, LoadError, TableSkeleton } from './ui.tsx';

const NUM = 'text-right tabular-nums';
const POSITIVE_QTY_RE = /^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/;

const refreshStock = () => queryClient.invalidateQueries({ queryKey: orpc.stock.key() });

function isPositiveQty(raw: string): boolean {
  const trimmed = raw.trim();
  return POSITIVE_QTY_RE.test(trimmed) && !/^0(?:\.0+)?$/.test(trimmed);
}

interface LotFormState {
  lotId: string | null;
  itemId: string;
  lotCode: string;
  manufactureDate: string;
  expiryDate: string;
  note: string;
  active: boolean;
}

const blankLot = (itemId: string): LotFormState => ({
  lotId: null,
  itemId,
  lotCode: '',
  manufactureDate: '',
  expiryDate: '',
  note: '',
  active: true,
});

const fromLot = (lot: StockLot): LotFormState => ({
  lotId: lot.id,
  itemId: lot.itemId,
  lotCode: lot.lotCode,
  manufactureDate: lot.manufactureDate ?? '',
  expiryDate: lot.expiryDate ?? '',
  note: lot.note ?? '',
  active: lot.active,
});

export function StockLotsSection({
  legalEntityId,
  ready,
  items,
  warehouses,
  canWrite,
  canManageSettings,
}: {
  legalEntityId: string | undefined;
  ready: boolean;
  items: readonly StockItem[];
  warehouses: readonly StockWarehouse[];
  canWrite: boolean;
  canManageSettings: boolean;
}) {
  const t = useTranslations('stock.lots');
  const locale = useLocale();
  const f = useFormat();

  const trackedItems = items.filter((i) => i.active && i.trackLots);
  const persistedWarehouses = warehouses.filter((w): w is StockWarehouse & { id: string } => w.active && w.id !== null);

  const [selectedItemId, setSelectedItemId] = useState<string>(() => trackedItems[0]?.id ?? '');
  const effectiveItemId = trackedItems.some((i) => i.id === selectedItemId) ? selectedItemId : (trackedItems[0]?.id ?? '');

  const [editingLot, setEditingLot] = useState<LotFormState | null>(null);
  const [moveDirection, setMoveDirection] = useState<'in' | 'out'>('in');
  const [moveDate, setMoveDate] = useState(() => vietnamToday());
  const [moveQuantity, setMoveQuantity] = useState('');
  const [moveWarehouseId, setMoveWarehouseId] = useState<string>('');
  const [moveLotId, setMoveLotId] = useState<string>('');
  const [fefoResult, setFefoResult] = useState<StockLotFefoPlan | null>(null);

  const settings = useQuery({
    ...orpc.stock.settings.get.queryOptions(),
    enabled: ready,
  });
  const [warnDaysDraft, setWarnDaysDraft] = useState<string>('');
  const effectiveWarnDays = warnDaysDraft !== '' ? warnDaysDraft : String(settings.data?.expiryWarnDays ?? 30);

  const lotsQuery = useQuery({
    ...orpc.stock.lots.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(effectiveItemId ? { itemId: effectiveItemId } : {}),
        includeInactive: true,
      },
    }),
    enabled: ready && trackedItems.length > 0 && effectiveItemId !== '',
  });

  const expiryAlert = useQuery({
    ...orpc.stock.lots.expiryAlert.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        lang: locale === 'en' ? 'en' : 'vi',
      },
    }),
    enabled: ready && trackedItems.length > 0,
  });

  const saveLot = useMutation({
    mutationFn: (form: LotFormState) =>
      client.stock.lots.save({
        lotId: form.lotId,
        itemId: form.itemId,
        lotCode: form.lotCode.trim(),
        manufactureDate: form.manufactureDate || null,
        expiryDate: form.expiryDate || null,
        note: form.note.trim() || null,
        active: form.active,
      }),
    onSuccess: async () => {
      setEditingLot(null);
      await refreshStock();
    },
  });

  const saveWarnDays = useMutation({
    mutationFn: (days: number) => client.stock.settings.set({ expiryWarnDays: days }),
    onSuccess: async () => {
      setWarnDaysDraft('');
      await refreshStock();
    },
  });

  const fefoLookup = useMutation({
    mutationFn: () =>
      client.stock.lots.fefoPlan({
        itemId: effectiveItemId,
        quantity: moveQuantity.trim(),
        warehouseId: moveWarehouseId || null,
      }),
    onSuccess: (plan) => {
      setFefoResult(plan);
      const first = plan.allocations[0];
      if (first) setMoveLotId(first.lotId);
    },
  });

  const recordMove = useMutation({
    mutationFn: () => {
      const signed = moveDirection === 'out' ? `-${moveQuantity.trim()}` : moveQuantity.trim();
      return client.stock.moves.record({
        itemId: effectiveItemId,
        date: moveDate,
        quantity: signed,
        warehouseId: moveWarehouseId || null,
        lotId: moveLotId || null,
        idempotencyKey: crypto.randomUUID(),
      });
    },
    onSuccess: async () => {
      setMoveQuantity('');
      setFefoResult(null);
      await refreshStock();
    },
  });

  if (trackedItems.length === 0) return null;

  const activeLotsForItem = (lotsQuery.data ?? []).filter((l) => l.active);
  const parsedWarnDays = Number.parseInt(effectiveWarnDays, 10);
  const warnDaysValid = Number.isInteger(parsedWarnDays) && parsedWarnDays >= 1 && parsedWarnDays <= STOCK_EXPIRY_WARN_DAYS_MAX;

  return (
    <section className="mt-8 space-y-4" aria-labelledby="stock-lots-heading" data-testid="stock-lots-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="stock-lots-heading" className="text-lg font-semibold text-foreground">
            {t('title')}
          </h2>
          <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        {canWrite && (
          <Button
            className="min-h-11"
            size="sm"
            disabled={editingLot !== null || effectiveItemId === ''}
            onClick={() => setEditingLot(blankLot(effectiveItemId))}
            data-testid="stock-lot-new"
          >
            {t('newLot')}
          </Button>
        )}
      </div>

      {/* Expiry warning panel with Ly summary and warnDays setting */}
      <Card className="block p-4" data-testid="stock-expiry-warnings">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h3 className="text-base font-medium text-foreground">{t('expiryTitle')}</h3>
            {expiryAlert.data && (expiryAlert.data.expiredCount > 0 || expiryAlert.data.expiringCount > 0) && (
              <div className="mt-1 flex flex-wrap gap-2">
                {expiryAlert.data.expiredCount > 0 && (
                  <Badge variant="destructive">{t('expiredCountBadge', { count: String(expiryAlert.data.expiredCount) })}</Badge>
                )}
                {expiryAlert.data.expiringCount > 0 && (
                  <Badge variant="secondary">{t('expiringCountBadge', { count: String(expiryAlert.data.expiringCount) })}</Badge>
                )}
              </div>
            )}
          </div>
          {canManageSettings && (
            <div className="flex items-end gap-2">
              <div className="space-y-1">
                <Label htmlFor="stock-expiry-warn-days">{t('warnDaysLabel')}</Label>
                <Input
                  id="stock-expiry-warn-days"
                  className="min-h-11 w-28"
                  inputMode="numeric"
                  value={effectiveWarnDays}
                  onChange={(e) => setWarnDaysDraft(e.target.value)}
                />
              </div>
              <Button
                className="min-h-11"
                variant="outline"
                size="sm"
                loading={saveWarnDays.isPending}
                disabled={!warnDaysValid || parsedWarnDays === settings.data?.expiryWarnDays}
                onClick={() => saveWarnDays.mutate(parsedWarnDays)}
                data-testid="stock-expiry-warn-save"
              >
                {t('saveWarnDays')}
              </Button>
            </div>
          )}
        </div>
        {saveWarnDays.error && <ErrorText>{errorMessage(saveWarnDays.error)}</ErrorText>}

        {expiryAlert.isPending ? (
          <TableSkeleton columns={5} />
        ) : expiryAlert.error ? (
          <LoadError error={expiryAlert.error} refetch={expiryAlert.refetch} isFetching={expiryAlert.isFetching} />
        ) : (
          <>
            <div className="mt-3 rounded-md border border-border bg-muted/40 p-3 text-sm" aria-live="polite" data-testid="stock-expiry-ai-summary">
              <p className="text-xs font-medium text-subtle-foreground">{t('coworkerLabel')}</p>
              <p className="mt-1 text-foreground">{expiryAlert.data.summary}</p>
              {expiryAlert.data.ai !== 'used' && (expiryAlert.data.expiredCount > 0 || expiryAlert.data.expiringCount > 0) && (
                <p className="mt-1 text-xs text-subtle-foreground">{t('fallbackCaption')}</p>
              )}
            </div>
            {expiryAlert.data.lots.length === 0 ? (
              <p className="mt-3 text-sm text-subtle-foreground">{t('expiryEmpty', { days: String(expiryAlert.data.warnDays) })}</p>
            ) : (
              <div className="mt-3">
                <DataTable head={[t('itemLabel'), t('lotCode'), t('expiryDate'), t('onHand'), t('status')]} numeric={[3]}>
                  {expiryAlert.data.lots.map((row) => (
                    <TableRow key={row.lotId} data-testid="stock-expiry-row">
                      <TableCell>
                        {row.itemCode} - {row.itemName}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{row.lotCode}</TableCell>
                      <TableCell className="tabular-nums">{f.date(row.expiryDate)}</TableCell>
                      <TableCell className={NUM}>
                        {row.onHand} {row.unit}
                      </TableCell>
                      <TableCell>
                        {row.status === 'expired' ? (
                          <Badge variant="destructive">{t('daysOverdue', { days: String(Math.abs(row.daysLeft)) })}</Badge>
                        ) : (
                          <Badge variant="secondary">{t('daysLeft', { days: String(row.daysLeft) })}</Badge>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </DataTable>
              </div>
            )}
          </>
        )}
      </Card>

      {/* Lot list + create/edit form */}
      <Card className="block p-4" data-testid="stock-lot-manager">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="w-full max-w-sm space-y-1">
            <Label htmlFor="stock-lot-item-filter">{t('itemLabel')}</Label>
            <NativeSelect
              id="stock-lot-item-filter"
              className="min-h-11"
              value={effectiveItemId}
              onChange={(e) => {
                setSelectedItemId(e.target.value);
                setMoveLotId('');
                setFefoResult(null);
              }}
            >
              {trackedItems.map((item) => (
                <NativeSelectOption key={item.id} value={item.id}>
                  {item.code} - {item.name} ({item.unit})
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>

        {editingLot && (
          <div className="mt-4 rounded-md border border-border p-4" data-testid="stock-lot-form">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1">
                <Label htmlFor="stock-lot-code">{t('lotCode')}</Label>
                <Input
                  id="stock-lot-code"
                  className="min-h-11"
                  value={editingLot.lotCode}
                  maxLength={80}
                  disabled={editingLot.lotId !== null}
                  placeholder={t('lotCodePlaceholder')}
                  onChange={(e) => setEditingLot((s) => (s ? { ...s, lotCode: e.target.value } : s))}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="stock-lot-mfg">{t('manufactureDate')}</Label>
                <Input
                  id="stock-lot-mfg"
                  className="min-h-11"
                  type="date"
                  value={editingLot.manufactureDate}
                  onChange={(e) => setEditingLot((s) => (s ? { ...s, manufactureDate: e.target.value } : s))}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="stock-lot-exp">{t('expiryDate')}</Label>
                <Input
                  id="stock-lot-exp"
                  className="min-h-11"
                  type="date"
                  value={editingLot.expiryDate}
                  onChange={(e) => setEditingLot((s) => (s ? { ...s, expiryDate: e.target.value } : s))}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="stock-lot-note">{t('note')}</Label>
                <Input
                  id="stock-lot-note"
                  className="min-h-11"
                  value={editingLot.note}
                  maxLength={500}
                  onChange={(e) => setEditingLot((s) => (s ? { ...s, note: e.target.value } : s))}
                />
              </div>
            </div>
            {saveLot.error && <ErrorText>{errorMessage(saveLot.error)}</ErrorText>}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                className="min-h-11"
                loading={saveLot.isPending}
                disabled={editingLot.lotCode.trim() === ''}
                onClick={() => saveLot.mutate(editingLot)}
                data-testid="stock-lot-save"
              >
                {t('saveLot')}
              </Button>
              <Button className="min-h-11" variant="ghost" onClick={() => setEditingLot(null)}>
                {t('cancel')}
              </Button>
            </div>
          </div>
        )}

        <div className="mt-4">
          {lotsQuery.isPending ? (
            <TableSkeleton columns={5} />
          ) : lotsQuery.error ? (
            <LoadError error={lotsQuery.error} refetch={lotsQuery.refetch} isFetching={lotsQuery.isFetching} />
          ) : (lotsQuery.data ?? []).length === 0 ? (
            <Empty compact title={t('emptyLots')} />
          ) : (
            <DataTable head={[t('lotCode'), t('manufactureDate'), t('expiryDate'), t('onHand'), t('status'), '']} numeric={[3]}>
              {(lotsQuery.data ?? []).map((lot) => (
                <TableRow key={lot.id} data-testid="stock-lot-row">
                  <TableCell className="font-mono text-xs">{lot.lotCode}</TableCell>
                  <TableCell className="tabular-nums">{lot.manufactureDate ? f.date(lot.manufactureDate) : '-'}</TableCell>
                  <TableCell className="tabular-nums">{lot.expiryDate ? f.date(lot.expiryDate) : '-'}</TableCell>
                  <TableCell className={NUM}>
                    {lot.onHand} {lot.unit}
                  </TableCell>
                  <TableCell>
                    <Badge variant={lot.active ? 'secondary' : 'outline'}>{lot.active ? t('statusActive') : t('statusInactive')}</Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    {canWrite && (
                      <Button className="min-h-11" variant="ghost" size="sm" onClick={() => setEditingLot(fromLot(lot))}>
                        {t('editLot')}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
        </div>
      </Card>

      {/* Manual stock move by lot + FEFO pick suggestion */}
      {canWrite && (
        <Card className="block p-4" data-testid="stock-lot-move-form">
          <h3 className="text-base font-medium text-foreground">{t('manualMoveTitle')}</h3>
          <p className="mt-1 text-xs text-subtle-foreground">{t('fefoHint')}</p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div className="space-y-1">
              <Label htmlFor="stock-lot-move-dir">{t('directionLabel')}</Label>
              <NativeSelect
                id="stock-lot-move-dir"
                className="min-h-11"
                value={moveDirection}
                onChange={(e) => setMoveDirection(e.target.value as 'in' | 'out')}
              >
                <NativeSelectOption value="in">{t('directionIn')}</NativeSelectOption>
                <NativeSelectOption value="out">{t('directionOut')}</NativeSelectOption>
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="stock-lot-move-date">{t('moveDate')}</Label>
              <Input
                id="stock-lot-move-date"
                className="min-h-11"
                type="date"
                value={moveDate}
                onChange={(e) => setMoveDate(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="stock-lot-move-qty">{t('quantity')}</Label>
              <Input
                id="stock-lot-move-qty"
                className="min-h-11"
                inputMode="decimal"
                value={moveQuantity}
                onChange={(e) => setMoveQuantity(e.target.value)}
              />
            </div>
            {persistedWarehouses.length > 1 && (
              <div className="space-y-1">
                <Label htmlFor="stock-lot-move-wh">{t('warehouse')}</Label>
                <NativeSelect
                  id="stock-lot-move-wh"
                  className="min-h-11"
                  value={moveWarehouseId}
                  onChange={(e) => setMoveWarehouseId(e.target.value)}
                >
                  <NativeSelectOption value="">-</NativeSelectOption>
                  {persistedWarehouses.map((w) => (
                    <NativeSelectOption key={w.id} value={w.id}>
                      {w.code} - {w.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="stock-lot-move-lot">{t('lotSelect')}</Label>
              <NativeSelect
                id="stock-lot-move-lot"
                className="min-h-11"
                value={moveLotId}
                onChange={(e) => setMoveLotId(e.target.value)}
              >
                <NativeSelectOption value="">{t('lotSelectPlaceholder')}</NativeSelectOption>
                {activeLotsForItem.map((lot) => (
                  <NativeSelectOption key={lot.id} value={lot.id}>
                    {lot.lotCode} ({lot.onHand} {lot.unit}
                    {lot.expiryDate ? `, ${f.date(lot.expiryDate)}` : ''})
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            {moveDirection === 'out' && (
              <Button
                className="min-h-11"
                variant="outline"
                size="sm"
                loading={fefoLookup.isPending}
                disabled={!isPositiveQty(moveQuantity) || effectiveItemId === ''}
                onClick={() => fefoLookup.mutate()}
                data-testid="stock-lot-fefo-btn"
              >
                {t('fefoButton')}
              </Button>
            )}
            <Button
              className="min-h-11"
              size="sm"
              loading={recordMove.isPending}
              disabled={!isPositiveQty(moveQuantity) || moveLotId === '' || effectiveItemId === ''}
              onClick={() => recordMove.mutate()}
              data-testid="stock-lot-move-submit"
            >
              {t('recordMove')}
            </Button>
          </div>

          {fefoLookup.error && <ErrorText>{errorMessage(fefoLookup.error)}</ErrorText>}
          {recordMove.error && <ErrorText>{errorMessage(recordMove.error)}</ErrorText>}

          {fefoResult && (
            <div className="mt-3 rounded-md border border-border bg-muted/40 p-3 text-xs" aria-live="polite" data-testid="stock-lot-fefo-result">
              {fefoResult.allocations.length > 0 && (
                <ul className="space-y-1">
                  {fefoResult.allocations.map((a) => (
                    <li key={a.lotId} className="font-mono">
                      {a.lotCode}: {a.allocated} / {a.available}
                      {a.expiryDate ? ` (${f.date(a.expiryDate)})` : ''}
                    </li>
                  ))}
                </ul>
              )}
              {fefoResult.shortfall !== '0' && (
                <p className="mt-1 font-medium text-destructive">{t('fefoShortfall', { shortfall: fefoResult.shortfall })}</p>
              )}
              {fefoResult.expiredLots.length > 0 && (
                <p className="mt-1 text-subtle-foreground">{t('fefoExpiredSkipped', { count: String(fefoResult.expiredLots.length) })}</p>
              )}
            </div>
          )}
        </Card>
      )}
    </section>
  );
}

export function HomeStockExpiryCard({
  slug,
  legalEntityId,
  enabled,
}: {
  slug: string;
  legalEntityId: string | undefined;
  enabled: boolean;
}) {
  const t = useTranslations('stock.lots');
  const expiring = useQuery({
    ...orpc.stock.lots.expiring.queryOptions({
      input: legalEntityId ? { legalEntityId, limit: 5 } : { limit: 5 },
    }),
    enabled,
  });

  if (!enabled || !expiring.data) return null;
  const total = expiring.data.expiredCount + expiring.data.expiringCount;
  if (total === 0) return null;

  return (
    <Card className="mt-4 block border-border bg-card p-4" data-testid="home-stock-expiry-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{t('homeTitle')}</h2>
          <div className="mt-1 flex flex-wrap gap-2">
            {expiring.data.expiredCount > 0 && (
              <Badge variant="destructive">{t('expiredCountBadge', { count: String(expiring.data.expiredCount) })}</Badge>
            )}
            {expiring.data.expiringCount > 0 && (
              <Badge variant="secondary">{t('expiringCountBadge', { count: String(expiring.data.expiringCount) })}</Badge>
            )}
          </div>
        </div>
        <Link
          to="/o/$slug/stock"
          params={{ slug }}
          className="inline-flex min-h-11 items-center rounded-md border border-border px-3 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {t('homeOpenStock')}
        </Link>
      </div>
    </Card>
  );
}
