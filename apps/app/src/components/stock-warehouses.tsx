// SPDX-License-Identifier: AGPL-3.0-only
// Multiple warehouses management card in Stock settings (#7040, Refs #2525, #2499; Build 14b).
// Unobtrusive for 1-warehouse SMEs: shows the default warehouse (Kho chính) with an "Add warehouse" button for owners/admins.
// Owners and admins can add, rename, switch default, and deactivate/reactivate non-default warehouses with zero balance.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { StockWarehouse } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, ErrorText, LoadError } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

interface WarehouseFormState {
  warehouseId: string | null;
  code: string;
  name: string;
  address: string;
}

const blankWarehouse = (): WarehouseFormState => ({
  warehouseId: null,
  code: '',
  name: '',
  address: '',
});

const fromWarehouse = (w: StockWarehouse): WarehouseFormState => ({
  warehouseId: w.id,
  code: w.code,
  name: w.name,
  address: w.address ?? '',
});

const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.stock.key() });

export function StockWarehousesCard({
  legalEntityId,
  ready,
  canManage,
}: {
  legalEntityId: string | undefined;
  ready: boolean;
  canManage: boolean;
}) {
  const t = useTranslations('stock.warehouses');
  const [showInactive, setShowInactive] = useState(false);
  const [editing, setEditing] = useState<WarehouseFormState | null>(null);

  const list = useQuery({
    ...orpc.stock.warehouses.list.queryOptions({ input: { legalEntityId, includeInactive: showInactive } }),
    enabled: ready,
  });

  const save = useMutation({
    mutationFn: (form: WarehouseFormState) =>
      client.stock.warehouses.save({
        ...(form.warehouseId ? { warehouseId: form.warehouseId } : {}),
        ...(legalEntityId ? { legalEntityId } : {}),
        code: form.code.trim(),
        name: form.name.trim(),
        address: form.address.trim() ? form.address.trim() : null,
      }),
    onSuccess: async () => {
      setEditing(null);
      await refresh();
    },
  });

  const setActive = useMutation({
    mutationFn: (v: { warehouseId: string; active: boolean }) => client.stock.warehouses.setActive(v),
    onSuccess: refresh,
  });

  const setDefault = useMutation({
    mutationFn: (warehouseId: string) => client.stock.warehouses.setDefault({ warehouseId }),
    onSuccess: refresh,
  });

  const busy = save.isPending || setActive.isPending || setDefault.isPending;
  const warehouses = list.data?.warehouses ?? [];
  const formReady = editing !== null && editing.code.trim() !== '' && editing.name.trim() !== '';

  return (
    <Card className="mb-6 block p-4" data-testid="stock-warehouses-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-sm text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {warehouses.some((w) => w.persisted) && (
            <label className="flex min-h-11 items-center gap-1.5 text-xs text-subtle-foreground">
              <input
                type="checkbox"
                checked={showInactive}
                onChange={(e) => setShowInactive(e.target.checked)}
                data-testid="stock-warehouses-show-inactive"
              />
              {t('showInactive')}
            </label>
          )}
          {canManage && editing === null && (
            <Button
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={() => {
                save.reset();
                setEditing(blankWarehouse());
              }}
              data-testid="stock-warehouse-new"
            >
              {t('add')}
            </Button>
          )}
        </div>
      </div>

      {editing && (
        <div className="mt-4 rounded-md border border-border p-3" data-testid="stock-warehouse-form">
          <h3 className="text-sm font-medium text-foreground">{editing.warehouseId ? t('editTitle') : t('newTitle')}</h3>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="stock-warehouse-code">{t('code')}</Label>
              <Input
                id="stock-warehouse-code"
                className="min-h-11"
                maxLength={40}
                value={editing.code}
                disabled={busy}
                onChange={(e) => setEditing({ ...editing, code: e.target.value })}
                data-testid="stock-warehouse-code"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="stock-warehouse-name">{t('name')}</Label>
              <Input
                id="stock-warehouse-name"
                className="min-h-11"
                maxLength={200}
                value={editing.name}
                disabled={busy}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                data-testid="stock-warehouse-name"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="stock-warehouse-address">{t('address')}</Label>
              <Input
                id="stock-warehouse-address"
                className="min-h-11"
                maxLength={400}
                value={editing.address}
                disabled={busy}
                onChange={(e) => setEditing({ ...editing, address: e.target.value })}
                data-testid="stock-warehouse-address"
              />
            </div>
          </div>
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              className="min-h-11"
              loading={save.isPending}
              disabled={!formReady || busy}
              onClick={() => save.mutate(editing)}
              data-testid="stock-warehouse-save"
            >
              {t('save')}
            </Button>
            <Button
              variant="ghost"
              className="min-h-11"
              disabled={busy}
              onClick={() => setEditing(null)}
            >
              {t('cancel')}
            </Button>
          </div>
        </div>
      )}

      {list.isPending ? (
        <p className="mt-3 text-sm text-subtle-foreground">{t('loading')}</p>
      ) : list.error ? (
        <div className="mt-3">
          <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />
        </div>
      ) : (
        <div className="mt-4">
          <DataTable head={[t('code'), t('name'), t('address'), '']} stacked>
            {warehouses.map((w) => (
              <TableRow key={w.id ?? 'virtual-default'} data-testid="stock-warehouse-row">
                <TableCell data-label={t('code')}>{w.code}</TableCell>
                <TableCell data-label={t('name')}>
                  {w.name}
                  {w.isDefault && (
                    <Badge variant="secondary" className="ml-2" data-testid="stock-warehouse-default-badge">
                      {t('defaultBadge')}
                    </Badge>
                  )}
                  {!w.active && (
                    <Badge variant="outline" className="ml-2" data-testid="stock-warehouse-inactive-badge">
                      {t('inactiveBadge')}
                    </Badge>
                  )}
                </TableCell>
                <TableCell data-label={t('address')}>{w.address ?? ''}</TableCell>
                <TableCell className="text-right">
                  {canManage && w.persisted && w.id && (
                    <span className="flex flex-wrap justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="min-h-11"
                        disabled={busy || editing !== null}
                        onClick={() => {
                          save.reset();
                          setEditing(fromWarehouse(w));
                        }}
                        data-testid="stock-warehouse-edit"
                      >
                        {t('edit')}
                      </Button>
                      {!w.isDefault && w.active && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="min-h-11"
                          loading={setDefault.isPending && setDefault.variables === w.id}
                          disabled={busy}
                          onClick={() => setDefault.mutate(w.id as string)}
                          data-testid="stock-warehouse-set-default"
                        >
                          {t('setDefault')}
                        </Button>
                      )}
                      {!w.isDefault && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="min-h-11"
                          loading={setActive.isPending && setActive.variables?.warehouseId === w.id}
                          disabled={busy}
                          onClick={() => setActive.mutate({ warehouseId: w.id as string, active: !w.active })}
                          data-testid="stock-warehouse-toggle-active"
                        >
                          {w.active ? t('deactivate') : t('activate')}
                        </Button>
                      )}
                    </span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        </div>
      )}

      {setActive.error && <ErrorText>{errorMessage(setActive.error)}</ErrorText>}
      {setDefault.error && <ErrorText>{errorMessage(setDefault.error)}</ErrorText>}
    </Card>
  );
}
