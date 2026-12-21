// SPDX-License-Identifier: AGPL-3.0-only
// Per-entity fiscal-year stock costing method settings card (#7039, Refs #2525, #2499; Build 14a).
// Owners and admins can choose between monthly_weighted_average (default), moving_average, and fifo for an open fiscal year.
// Once any month in that fiscal year is closed, the selector locks and shows a locked badge.
// Household entities selecting moving_average or fifo see a Circular 152 notice.
// Every role can ask Ly ({finance}) for a plain-language explanation, degrading cleanly to deterministic text when AI is off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { STOCK_COSTING_METHODS, vietnamToday, type StockCostingMethod } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, LoadError } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

export function StockCostingCard({
  legalEntityId,
  ready,
  canManage,
}: {
  legalEntityId: string | undefined;
  ready: boolean;
  canManage: boolean;
}) {
  const t = useTranslations('stock');
  const locale = useLocale();
  const lang: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const currentYear = Number(vietnamToday().slice(0, 4));
  const yearChoices = [currentYear - 1, currentYear, currentYear + 1];
  const [fiscalYear, setFiscalYear] = useState(currentYear);

  const policy = useQuery({
    ...orpc.stock.costing.get.queryOptions({ input: { legalEntityId, fiscalYear } }),
    enabled: ready,
  });

  const [draft, setDraft] = useState<StockCostingMethod | null>(null);
  const view = policy.data;
  const selected: StockCostingMethod = draft ?? view?.method ?? 'monthly_weighted_average';

  const save = useMutation({
    mutationFn: (method: StockCostingMethod) => client.stock.costing.set({ legalEntityId, fiscalYear, method }),
    onSuccess: async () => {
      setDraft(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.stock.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.financeInventoryHealth.workbench.key() }),
      ]);
    },
  });

  const explain = useMutation({
    mutationFn: () =>
      client.stock.costing.explain({
        legalEntityId,
        fiscalYear,
        method: selected,
        lang,
      }),
  });

  const dirty = view !== undefined && selected !== view.method;
  const busy = save.isPending || explain.isPending;
  const showHouseholdNotice = Boolean(view?.isHousehold && selected !== 'monthly_weighted_average');

  return (
    <Card className="mb-6 block p-4" data-testid="stock-costing-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-medium text-foreground">
            {t('costing.title')}{' '}
            {view?.locked && (
              <Badge variant="secondary" className="ml-1" data-testid="stock-costing-locked">
                {t('costing.lockedBadge')}
              </Badge>
            )}
          </h2>
          <p className="text-sm text-subtle-foreground">{t('costing.subtitle')}</p>
        </div>
        <div className="flex items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="stock-costing-year">{t('costing.fiscalYear')}</Label>
            <NativeSelect
              id="stock-costing-year"
              className="min-h-11"
              value={String(fiscalYear)}
              disabled={busy}
              onChange={(e) => {
                setFiscalYear(Number(e.target.value));
                setDraft(null);
                explain.reset();
                save.reset();
              }}
              data-testid="stock-costing-year"
            >
              {yearChoices.map((y) => (
                <NativeSelectOption key={y} value={String(y)}>
                  {String(y)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>
      </div>

      {policy.isPending ? (
        <p className="mt-3 text-sm text-subtle-foreground">{t('costing.loading')}</p>
      ) : policy.error ? (
        <div className="mt-3">
          <LoadError error={policy.error} refetch={policy.refetch} isFetching={policy.isFetching} />
        </div>
      ) : view ? (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-64 flex-1 space-y-1">
              <Label htmlFor={canManage ? 'stock-costing-method' : undefined}>{t('costing.methodLabel')}</Label>
              {canManage ? (
                <NativeSelect
                  id="stock-costing-method"
                  className="min-h-11 w-full"
                  value={selected}
                  disabled={view.locked || busy}
                  onChange={(e) => {
                    setDraft(e.target.value as StockCostingMethod);
                    explain.reset();
                    save.reset();
                  }}
                  data-testid="stock-costing-method"
                >
                  {STOCK_COSTING_METHODS.map((m) => (
                    <NativeSelectOption key={m} value={m}>
                      {t(`costing.methods.${m}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              ) : (
                <p id="stock-costing-method" className="py-2 text-sm font-medium text-foreground" data-testid="stock-costing-method-readonly">
                  {t(`costing.methods.${view.method}`)}
                </p>
              )}
            </div>
            {canManage && !view.locked && (
              <Button
                className="min-h-11"
                loading={save.isPending}
                disabled={!dirty || busy}
                onClick={() => save.mutate(selected)}
                data-testid="stock-costing-save"
              >
                {t('save')}
              </Button>
            )}
            <Button
              variant="outline"
              className="min-h-11"
              loading={explain.isPending}
              disabled={busy}
              onClick={() => explain.mutate()}
              data-testid="stock-costing-explain-btn"
            >
              {t('costing.askExplain')}
            </Button>
          </div>

          {view.locked && (
            <p className="text-xs text-subtle-foreground" data-testid="stock-costing-locked-hint">
              {t('costing.lockedHint', { year: String(view.fiscalYear), month: view.firstClosedMonth ?? '' })}
            </p>
          )}

          {showHouseholdNotice && (
            <Alert data-testid="stock-costing-household-notice">
              <AlertDescription>{t('costing.householdNotice')}</AlertDescription>
            </Alert>
          )}

          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
          {explain.error && <ErrorText>{errorMessage(explain.error)}</ErrorText>}

          {explain.data && (
            <div className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground" aria-live="polite" data-testid="stock-costing-explain-card">
              <p>{explain.data.explanation}</p>
              {explain.data.ai !== 'used' && (
                <p className="mt-1 text-xs text-subtle-foreground" data-testid="stock-costing-explain-fallback">
                  {t('costing.fallbackCaption')}
                </p>
              )}
            </div>
          )}
        </div>
      ) : null}
    </Card>
  );
}
