// SPDX-License-Identifier: AGPL-3.0-only
// Per-entity fiscal-year stock costing method settings card (#7039, Refs #2525, #2499; Build 14a; tenant hardening #12744).
// Owners and admins can choose between monthly_weighted_average (default), moving_average, and fifo for an open fiscal year.
// Once any month in that fiscal year is closed, the selector locks and shows a locked badge.
// Household entities selecting moving_average or fifo see a Circular 152 notice.
// Every role can request a plain-language explanation from the finance coworker, degrading cleanly to deterministic text when AI is off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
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
import { parseOrgPathname } from '../lib/org-path.ts';

function safeDecodeSlug(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function resolveRouterSlug(router: ReturnType<typeof useRouter> | undefined): string | undefined {
  const matches = router?.state?.matches;
  if (!Array.isArray(matches)) return undefined;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const candidate = (matches[i]?.params as { slug?: unknown } | undefined)?.slug;
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return undefined;
}

export function StockCostingCard({
  legalEntityId,
  ready,
  canManage,
  slug,
}: {
  legalEntityId: string | undefined;
  ready: boolean;
  canManage: boolean;
  slug?: string | undefined;
}) {
  const t = useTranslations('stock');
  const locale = useLocale();
  const lang: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const router = useRouter({ warn: false });
  const routerSlug = resolveRouterSlug(router);
  const pathSlug =
    typeof window !== 'undefined' && window.location?.pathname
      ? parseOrgPathname(window.location.pathname)?.slug
      : undefined;
  const activeSlug =
    slug !== undefined
      ? slug
      : (routerSlug ?? (pathSlug !== undefined ? safeDecodeSlug(pathSlug) : undefined));
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never display, explain, or save stock costing settings from a previous tenant across an org switch.
  const orgMatchesSlug =
    activeSlug === undefined ? true : Boolean(activeSlug) && org.data?.slug === activeSlug;

  const currentYear = Number(vietnamToday().slice(0, 4));
  const yearChoices = [currentYear - 1, currentYear, currentYear + 1];
  const [fiscalYear, setFiscalYear] = useState(currentYear);
  const [draft, setDraft] = useState<StockCostingMethod | null>(null);
  const [explainScope, setExplainScope] = useState<string | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({ slug: activeSlug, legalEntityId }));

  if (seenScope.slug !== activeSlug || seenScope.legalEntityId !== legalEntityId) {
    setSeenScope({ slug: activeSlug, legalEntityId });
    setFiscalYear(currentYear);
    setDraft(null);
    setExplainScope(null);
  }

  const currentScopeKey = `${activeSlug ?? ''}:${legalEntityId ?? ''}:${fiscalYear}`;

  const policy = useQuery({
    ...orpc.stock.costing.get.queryOptions({ input: { legalEntityId, fiscalYear } }),
    enabled: ready && orgMatchesSlug,
  });

  const view = orgMatchesSlug ? policy.data : undefined;
  const selected: StockCostingMethod = draft ?? view?.method ?? 'monthly_weighted_average';
  const currentExplainKey = `${currentScopeKey}:${selected}`;

  // Refs guard detached in-flight mutations so a settled request from a previous tenant/entity/method never mutates or invalidates the new scope.
  const currentScopeKeyRef = useRef(currentScopeKey);
  const currentExplainKeyRef = useRef(currentExplainKey);
  useEffect(() => {
    currentScopeKeyRef.current = currentScopeKey;
    currentExplainKeyRef.current = currentExplainKey;
  }, [currentScopeKey, currentExplainKey]);

  const save = useMutation({
    mutationFn: (vars: {
      legalEntityId: string | undefined;
      fiscalYear: number;
      method: StockCostingMethod;
      scopeKey: string;
    }) =>
      client.stock.costing.set({
        legalEntityId: vars.legalEntityId,
        fiscalYear: vars.fiscalYear,
        method: vars.method,
      }),
    onSuccess: async (_res, vars) => {
      if (vars.scopeKey !== currentScopeKeyRef.current) return;
      setDraft(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.stock.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.financeInventoryHealth.workbench.key() }),
      ]);
    },
  });

  const explain = useMutation({
    mutationFn: (vars: {
      legalEntityId: string | undefined;
      fiscalYear: number;
      method: StockCostingMethod;
      explainKey: string;
    }) =>
      client.stock.costing.explain({
        legalEntityId: vars.legalEntityId,
        fiscalYear: vars.fiscalYear,
        method: vars.method,
        lang,
      }),
    onSuccess: (_res, vars) => {
      if (vars.explainKey !== currentExplainKeyRef.current) return;
      setExplainScope(vars.explainKey);
    },
  });

  const resetSave = save.reset;
  const resetExplain = explain.reset;
  useEffect(() => {
    resetSave();
    resetExplain();
  }, [activeSlug, legalEntityId, resetSave, resetExplain]);

  if (!orgMatchesSlug) return null;

  const dirty = view !== undefined && selected !== view.method;
  const busy = save.isPending || explain.isPending;
  const showHouseholdNotice = Boolean(view?.isHousehold && selected !== 'monthly_weighted_average');
  const activeExplainData = explainScope === currentExplainKey ? explain.data : undefined;

  return (
    <Card className="mb-6 block p-4" data-testid="stock-costing-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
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
              className="[&_select]:min-h-11"
              value={String(fiscalYear)}
              disabled={busy}
              onChange={(e) => {
                setFiscalYear(Number(e.target.value));
                setDraft(null);
                setExplainScope(null);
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
            <div className="w-full min-w-0 flex-1 space-y-1 sm:w-auto sm:min-w-64">
              <Label htmlFor={canManage ? 'stock-costing-method' : undefined}>{t('costing.methodLabel')}</Label>
              {canManage ? (
                <NativeSelect
                  id="stock-costing-method"
                  className="w-full [&_select]:min-h-11"
                  value={selected}
                  disabled={view.locked || busy}
                  onChange={(e) => {
                    setDraft(e.target.value as StockCostingMethod);
                    setExplainScope(null);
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
                type="button"
                className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                loading={save.isPending}
                disabled={!orgMatchesSlug || !dirty || busy}
                onClick={() => {
                  if (!orgMatchesSlug) return;
                  save.mutate({
                    legalEntityId,
                    fiscalYear,
                    method: selected,
                    scopeKey: currentScopeKey,
                  });
                }}
                data-testid="stock-costing-save"
              >
                {t('save')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              loading={explain.isPending}
              disabled={!orgMatchesSlug || busy}
              onClick={() => {
                if (!orgMatchesSlug) return;
                explain.mutate({
                  legalEntityId,
                  fiscalYear,
                  method: selected,
                  explainKey: currentExplainKey,
                });
              }}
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

          {activeExplainData && (
            <div className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground" aria-live="polite" data-testid="stock-costing-explain-card">
              <p>{activeExplainData.explanation}</p>
              {activeExplainData.ai !== 'used' && (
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
