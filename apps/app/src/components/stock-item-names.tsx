// SPDX-License-Identifier: AGPL-3.0-only
// The names taught to one stock item (#7467): the panel lists what a person's "Gán" (or a platform order) taught, and lets a person forget a wrong one, so the line that carries it
// waits in the unassigned list again. The coworker only suggests an item; a name is taught and forgotten by a person's own click (the same rule as the Gán button).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { StockAlias, StockItem } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { DataTable, ErrorText, LoadError, TableSkeleton } from './ui.tsx';

const KNOWN_SOURCES = ['text', 'shopee', 'tiktok_shop', 'lazada'] as const;
const isKnownSource = (source: string): source is (typeof KNOWN_SOURCES)[number] => (KNOWN_SOURCES as readonly string[]).includes(source);

// Taught names change what a line matches, and the unassigned list and the item's moves read the same stock tree.
const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.stock.key() });

export function StockItemNames({ item, canWrite, onClose }: { item: StockItem; canWrite: boolean; onClose: () => void }) {
  const t = useTranslations('stock');
  const f = useFormat();
  const names = useQuery(orpc.stock.aliases.list.queryOptions({ input: { itemId: item.id } }));
  // Forgetting is asked once, on the row, as a reversal is: the name stays taught until the person confirms.
  const [confirming, setConfirming] = useState<string | null>(null);
  const forget = useMutation({
    mutationFn: (aliasId: string) => client.stock.aliases.forget({ aliasId }),
    // A late answer must not close the prompt now open on another row: clear it only when it is still this alias's.
    onSuccess: (_result, aliasId) => {
      setConfirming((current) => (current === aliasId ? null : current));
      refresh();
    },
  });
  const sourceLabel = (alias: StockAlias) => (isKnownSource(alias.source) ? t(`nameSources.${alias.source}`) : alias.source);
  return (
    <Card className="mb-6 block p-4" aria-label={t('namesTitle', { name: item.name })} data-testid="stock-names">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-medium text-foreground">{t('namesTitle', { name: item.name })}</h2>
        <Button variant="ghost" size="sm" onClick={onClose}>
          {t('close')}
        </Button>
      </div>
      <p className="mt-1 text-sm text-subtle-foreground">{t('namesHint')}</p>
      {names.isPending ? (
        <TableSkeleton columns={6} />
      ) : names.error ? (
        <LoadError error={names.error} refetch={names.refetch} isFetching={names.isFetching} />
      ) : names.data.length === 0 ? (
        <p className="mt-3 text-sm text-subtle-foreground" data-testid="stock-names-empty">
          {t('namesEmpty')}
        </p>
      ) : (
        <DataTable head={[t('nameKey'), t('nameFactor'), t('nameUnit'), t('nameSource'), t('nameTaught'), '']} numeric={[1]} stacked>
          {names.data.map((alias) => (
            <TableRow key={alias.id} data-testid="stock-name">
              <TableCell data-label={t('nameKey')}>{alias.key}</TableCell>
              <TableCell data-label={t('nameFactor')} className="text-right tabular-nums">
                {alias.factor}
              </TableCell>
              <TableCell data-label={t('nameUnit')}>{alias.unit ?? t('nameAnyUnit')}</TableCell>
              <TableCell data-label={t('nameSource')}>{sourceLabel(alias)}</TableCell>
              <TableCell data-label={t('nameTaught')} className="tabular-nums">
                {f.dateTime(alias.createdAt)}
              </TableCell>
              <TableCell className="text-right">
                {canWrite &&
                  (confirming === alias.id ? (
                    <span className="inline-flex flex-wrap items-center justify-end gap-2">
                      <span className="text-sm text-muted-foreground">{t('nameForgetAsk', { key: alias.key })}</span>
                      <Button variant="ghost" size="sm" loading={forget.isPending && forget.variables === alias.id} onClick={() => forget.mutate(alias.id)} data-testid="stock-name-forget-confirm">
                        {t('nameForgetConfirm')}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setConfirming(null)}>
                        {t('cancel')}
                      </Button>
                    </span>
                  ) : (
                    <Button variant="ghost" size="sm" aria-label={t('nameForgetLabel', { key: alias.key })} onClick={() => setConfirming(alias.id)} data-testid="stock-name-forget">
                      {t('nameForget')}
                    </Button>
                  ))}
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}
      {forget.error && <ErrorText>{errorMessage(forget.error)}</ErrorText>}
    </Card>
  );
}
