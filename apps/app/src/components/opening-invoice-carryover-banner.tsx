// SPDX-License-Identifier: AGPL-3.0-only
// Carry-over banner for opening balance invoice breakdowns (#6906, slice 2 of #6898).
// Shown on /opening-balance for owners and admins when an opening entry is in force and inert invoices remain on a reversed opening entry.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useChosenEntity } from './entity-switcher.tsx';
import { DataTable, ErrorText, Notice, RowsSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

export function OpeningInvoiceCarryOverBanner({
  defaultOpen = false,
  enabled = true,
  bookCurrency,
}: { defaultOpen?: boolean; enabled?: boolean; bookCurrency?: string | undefined } = {}) {
  const t = useTranslations('openingBalance.carryOver');
  const f = useFormat();
  const entity = useChosenEntity();
  const [showDetails, setShowDetails] = useState(defaultOpen);

  const list = useQuery({
    ...orpc.openingInvoice.list.queryOptions({ input: { legalEntityId: entity.legalEntityId } }),
    enabled: enabled && entity.ready,
  });

  const hasInert = Boolean(list.data?.openingEntry && list.data.inertInvoices > 0);
  const preview = useQuery({
    ...orpc.openingInvoice.carryOverPreview.queryOptions({ input: { legalEntityId: entity.legalEntityId } }),
    enabled: enabled && entity.ready && hasInert,
  });

  const carryOver = useMutation(
    orpc.openingInvoice.carryOver.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries();
      },
    }),
  );

  const resetCarryOver = carryOver.reset;
  const prevEntityRef = useRef(entity.legalEntityId);
  useEffect(() => {
    if (prevEntityRef.current !== entity.legalEntityId) {
      prevEntityRef.current = entity.legalEntityId;
      setShowDetails(defaultOpen);
      resetCarryOver();
    }
  }, [entity.legalEntityId, defaultOpen, resetCarryOver]);

  if (!enabled || !entity.ready) return null;
  if (!hasInert && !carryOver.data) return null;

  const previewData = preview.data;
  const fitting = previewData?.fitting ?? [];
  const skipped = previewData?.skipped ?? [];
  const hasCandidates = fitting.length > 0 || skipped.length > 0;

  if (!carryOver.data && !preview.isLoading && !preview.error && previewData && !hasCandidates) {
    return null;
  }

  return (
    <Card className="block p-4" data-testid="opening-invoice-carryover-banner">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-sm font-medium text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('summary', { count: list.data?.inertInvoices ?? fitting.length + skipped.length })}
          </p>
        </div>
        {previewData && fitting.length > 0 && (
          <Button
            className="min-h-11"
            loading={carryOver.isPending}
            disabled={carryOver.isPending}
            onClick={() => carryOver.mutate({ legalEntityId: entity.legalEntityId })}
            data-testid="opening-invoice-carryover-confirm"
          >
            {t('confirm', { count: fitting.length })}
          </Button>
        )}
      </div>

      {carryOver.data && (
        <div className="mt-3" data-testid="opening-invoice-carryover-done">
          <Notice>
            {t('done', { carried: carryOver.data.carriedCount, skipped: carryOver.data.skippedCount })}
          </Notice>
        </div>
      )}

      {carryOver.error && (
        <div className="mt-3">
          <ErrorText>{errorMessage(carryOver.error)}</ErrorText>
        </div>
      )}

      {preview.isLoading ? (
        <div className="mt-3">
          <RowsSkeleton rows={2} />
        </div>
      ) : preview.error ? (
        <div className="mt-3">
          <ErrorText>{errorMessage(preview.error)}</ErrorText>
        </div>
      ) : previewData && hasCandidates ? (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge variant="secondary" data-testid="opening-invoice-carryover-fitting-count">
              {t('fittingBadge', { count: fitting.length })}
            </Badge>
            {skipped.length > 0 && (
              <Badge variant="outline" data-testid="opening-invoice-carryover-skipped-count">
                {t('skippedBadge', { count: skipped.length })}
              </Badge>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11"
              aria-expanded={showDetails}
              onClick={() => setShowDetails((open) => !open)}
              data-testid="opening-invoice-carryover-toggle"
            >
              {showDetails ? t('hidePreview') : t('showPreview')}
            </Button>
          </div>

          {showDetails && (
            <div className="space-y-4">
              {fitting.length > 0 && (
                <div className="space-y-2" data-testid="opening-invoice-carryover-fitting-list">
                  <h3 className="text-xs font-medium text-foreground">{t('fittingHeading')}</h3>
                  <DataTable
                    numeric={[4]}
                    head={[
                      t('columns.party'),
                      t('columns.account'),
                      t('columns.invoiceNumber'),
                      t('columns.issueDate'),
                      t('columns.amount'),
                    ]}
                  >
                    {fitting.map((item) => (
                      <TableRow key={`${item.accountCode}:${item.partyId}:${item.invoiceNumber}`} className="hover:bg-transparent">
                        <TableCell className="text-foreground">{item.partyName}</TableCell>
                        <TableCell className="font-mono text-muted-foreground">{item.accountCode}</TableCell>
                        <TableCell className="font-mono text-foreground">{item.invoiceNumber}</TableCell>
                        <TableCell className="text-muted-foreground tabular-nums">{f.date(item.issueDate)}</TableCell>
                        <TableCell className="text-right tabular-nums">{f.money(item.amount, bookCurrency)}</TableCell>
                      </TableRow>
                    ))}
                  </DataTable>
                </div>
              )}

              {skipped.length > 0 && (
                <div className="space-y-2" data-testid="opening-invoice-carryover-skipped-list">
                  <h3 className="text-xs font-medium text-foreground">{t('skippedHeading')}</h3>
                  <DataTable
                    numeric={[4]}
                    head={[
                      t('columns.party'),
                      t('columns.account'),
                      t('columns.invoiceNumber'),
                      t('columns.issueDate'),
                      t('columns.amount'),
                      t('columns.reason'),
                    ]}
                  >
                    {skipped.map((item) => (
                      <TableRow key={`${item.accountCode}:${item.partyId}:${item.invoiceNumber}:${item.reason}`} className="hover:bg-transparent">
                        <TableCell className="text-foreground">{item.partyName}</TableCell>
                        <TableCell className="font-mono text-muted-foreground">{item.accountCode}</TableCell>
                        <TableCell className="font-mono text-foreground">{item.invoiceNumber}</TableCell>
                        <TableCell className="text-muted-foreground tabular-nums">{f.date(item.issueDate)}</TableCell>
                        <TableCell className="text-right tabular-nums">{f.money(item.amount, bookCurrency)}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{t(`reasons.${item.reason}`)}</TableCell>
                      </TableRow>
                    ))}
                  </DataTable>
                </div>
              )}
            </div>
          )}
        </div>
      ) : null}
    </Card>
  );
}
