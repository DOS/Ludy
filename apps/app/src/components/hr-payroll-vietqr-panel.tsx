// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11E (S11-5, #7023): Per-employee payroll VietQR payment codes panel for Micro-SME approved runs.
// Non-custodial: generates standard NAPAS 247 (EMVCo QRIBFTTA) codes on explicit user click after step-up MFA,
// keeps sensitive account numbers hidden until requested and cleared on hide/unmount, and never initiates transfers.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { HrPayrollVietQrItem, HrPayrollVietQrList, HrPayrollVietQrStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StepUpPrompt } from './two-factor.tsx';
import { Empty, ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired } from '../lib/api.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';

const PHONE_TARGET = 'max-md:min-h-11';
const PHONE_SELECT = 'max-md:[&_select]:min-h-11';

const STATUS_BADGE_VARIANT: Record<HrPayrollVietQrStatus, 'success' | 'warning' | 'destructive' | 'secondary'> = {
  ready: 'success',
  missing_account: 'destructive',
  missing_bank: 'destructive',
  unsupported_bank_bin: 'warning',
  invalid_account_format: 'warning',
};

type StatusFilter = 'all' | 'ready' | 'attention';

export function filterVietQrItems(
  items: readonly HrPayrollVietQrItem[],
  statusFilter: StatusFilter,
  bankFilter: string,
): HrPayrollVietQrItem[] {
  return items.filter((item) => {
    if (statusFilter === 'ready' && item.status !== 'ready') return false;
    if (statusFilter === 'attention' && item.status === 'ready') return false;
    if (bankFilter !== '' && (item.bankCode ?? '__none__') !== bankFilter) return false;
    return true;
  });
}

export function HrPayrollVietQrPanel({
  runId,
  month,
  dataOverride,
}: {
  runId: string;
  month: string;
  dataOverride?: HrPayrollVietQrList | undefined;
}) {
  const t = useTranslations('hrPayroll.vietqr');
  const f = useFormat();

  const [trackedRunId, setTrackedRunId] = useState(runId);
  const [loadedData, setLoadedData] = useState<HrPayrollVietQrList | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [bankFilter, setBankFilter] = useState('');
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [paidIds, setPaidIds] = useState<ReadonlySet<string>>(() => new Set());

  const loadReqRef = useRef(0);

  const load = useMutation({
    mutationFn: (vars: { targetRunId: string; requestId: number }) =>
      client.hr.payroll.vietqrList({ runId: vars.targetRunId }),
    onSuccess: (result, vars) => {
      if (vars.targetRunId !== runId || vars.requestId !== loadReqRef.current) return;
      setLoadedData(result);
      setRevealedIds(new Set());
      setStatusFilter('all');
      setBankFilter('');
    },
  });

  if (trackedRunId !== runId) {
    setTrackedRunId(runId);
    setLoadedData(null);
    setRevealedIds(new Set());
    setPaidIds(new Set());
    setStatusFilter('all');
    setBankFilter('');
  }

  useEffect(() => {
    loadReqRef.current += 1;
  }, [runId]);

  const data = dataOverride ?? loadedData;
  const loadPending = load.isPending && load.variables?.targetRunId === runId;
  const loadError = load.error && load.variables?.targetRunId === runId ? load.error : null;
  const stepUp = isStepUpRequired(loadError);

  const bankChoices = useMemo(() => {
    if (!data) return [];
    const seen = new Map<string, string>();
    for (const item of data.items) {
      if (item.bankCode) {
        seen.set(item.bankCode, item.bankShortName ? `${item.bankShortName} (${item.bankCode})` : item.bankCode);
      }
    }
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1], 'vi'));
  }, [data]);

  const visibleItems = useMemo(
    () => (data ? filterVietQrItems(data.items, statusFilter, bankFilter) : []),
    [data, statusFilter, bankFilter],
  );

  const toggleReveal = (employeeId: string) => {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(employeeId)) next.delete(employeeId);
      else next.add(employeeId);
      return next;
    });
  };

  const togglePaid = (employeeId: string) => {
    setPaidIds((prev) => {
      const next = new Set(prev);
      if (next.has(employeeId)) next.delete(employeeId);
      else next.add(employeeId);
      return next;
    });
  };

  const hideLoaded = () => {
    loadReqRef.current += 1;
    setLoadedData(null);
    setRevealedIds(new Set());
    setPaidIds(new Set());
    setStatusFilter('all');
    setBankFilter('');
    load.reset();
  };

  const triggerLoad = () => {
    const requestId = (loadReqRef.current += 1);
    load.mutate({ targetRunId: runId, requestId });
  };

  return (
    <Card className="mt-6 block p-4 print:hidden" aria-label={t('title')} data-testid="hr-payroll-vietqr-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            <Badge variant="outline">{month}</Badge>
          </div>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
          <p className="text-xs text-muted-foreground" data-testid="hr-vietqr-disclaimer">
            {t('disclaimer')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!data && (
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              loading={loadPending}
              onClick={triggerLoad}
              data-testid="hr-vietqr-generate"
            >
              {loadPending ? t('generating') : t('generate')}
            </Button>
          )}
          {data && !dataOverride && (
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              onClick={hideLoaded}
              data-testid="hr-vietqr-hide"
            >
              {t('hide')}
            </Button>
          )}
        </div>
      </div>

      {stepUp && (
        <div className="mt-3" data-testid="hr-vietqr-stepup">
          <StepUpPrompt
            action={t('stepUp')}
            onVerified={triggerLoad}
            onCancel={() => load.reset()}
          />
        </div>
      )}

      {loadError && !stepUp && (
        <div className="mt-3">
          <ErrorText>{errorMessage(loadError)}</ErrorText>
        </div>
      )}

      {data && (
        <div className="mt-4 space-y-4" data-testid="hr-vietqr-results">
          <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/30 p-3 sm:grid-cols-4" data-testid="hr-vietqr-summary">
            <div>
              <div className="text-xs text-muted-foreground">{t('summaryReady')}</div>
              <div className="text-sm font-semibold tabular-nums text-foreground" data-testid="hr-vietqr-ready-count">
                {data.readyCount} / {data.items.length}
              </div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t('summaryReadyTotal')}</div>
              <div className="text-sm font-semibold tabular-nums text-foreground" data-testid="hr-vietqr-ready-total">
                {f.money(data.readyTotal, 'VND')}
              </div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t('summarySkipped')}</div>
              <div className="text-sm font-semibold tabular-nums text-foreground" data-testid="hr-vietqr-skipped-count">
                {data.skippedCount}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">{t('summaryMemo')}</div>
              <div className="min-w-0 break-all font-mono text-sm font-semibold text-foreground" data-testid="hr-vietqr-memo">
                {data.memo}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor={`hr-vietqr-status-${runId}`} className="text-xs text-muted-foreground">
                {t('filterStatusLabel')}
              </Label>
              <NativeSelect
                id={`hr-vietqr-status-${runId}`}
                className={PHONE_SELECT}
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
                data-testid="hr-vietqr-status-filter"
              >
                <NativeSelectOption value="all">{t('filterAll')}</NativeSelectOption>
                <NativeSelectOption value="ready">{t('filterReady')}</NativeSelectOption>
                <NativeSelectOption value="attention">{t('filterNeedsAttention')}</NativeSelectOption>
              </NativeSelect>
            </div>

            {bankChoices.length > 0 && (
              <div className="space-y-1">
                <Label htmlFor={`hr-vietqr-bank-${runId}`} className="text-xs text-muted-foreground">
                  {t('filterBankLabel')}
                </Label>
                <NativeSelect
                  id={`hr-vietqr-bank-${runId}`}
                  className={PHONE_SELECT}
                  value={bankFilter}
                  onChange={(e) => setBankFilter(e.target.value)}
                  data-testid="hr-vietqr-bank-filter"
                >
                  <NativeSelectOption value="">{t('filterBankAll')}</NativeSelectOption>
                  {bankChoices.map(([code, label]) => (
                    <NativeSelectOption key={code} value={code}>
                      {label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
          </div>

          {data.items.length === 0 ? (
            <Empty compact title={t('emptyList')} />
          ) : visibleItems.length === 0 ? (
            <Empty compact title={t('emptyFilter')} />
          ) : (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3" data-testid="hr-vietqr-grid">
              {visibleItems.map((item) => {
                const qr = item.qrPayload ? safeQrSvgPath(item.qrPayload) : null;
                const revealed = revealedIds.has(item.employeeId);
                const paid = paidIds.has(item.employeeId);
                return (
                  <Card
                    key={item.employeeId}
                    className="flex min-w-0 flex-col justify-between gap-3 p-4"
                    data-testid={`hr-vietqr-card-${item.employeeId}`}
                  >
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate text-sm font-semibold text-foreground">{item.displayName}</div>
                          <div className="text-xs text-muted-foreground">
                            {item.bankShortName ?? item.bankCode ?? t('status.missing_bank')}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={STATUS_BADGE_VARIANT[item.status]} data-testid={`hr-vietqr-status-${item.employeeId}`}>
                            {t(`status.${item.status}`)}
                          </Badge>
                          {paid && <Badge variant="secondary">{t('paidDoneBadge')}</Badge>}
                        </div>
                      </div>

                      <div className="rounded-md border border-border bg-muted/20 p-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted-foreground">{t('amountLabel')}</span>
                          <span className="font-semibold tabular-nums text-foreground">{f.money(item.amount, 'VND')}</span>
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <span className="text-muted-foreground">{t('memoLabel')}</span>
                          <span className="min-w-0 break-all text-right font-mono font-medium text-foreground">{item.memo}</span>
                        </div>
                        {item.maskedAccount && (
                          <div className="mt-1 flex items-center justify-between gap-2">
                            <span className="text-muted-foreground">{t('accountLabel')}</span>
                            <span className="font-mono font-medium text-foreground" data-testid={`hr-vietqr-acct-${item.employeeId}`}>
                              {revealed && item.accountNumber ? item.accountNumber : item.maskedAccount}
                            </span>
                          </div>
                        )}
                      </div>

                      {item.accountNumber && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className={`${PHONE_TARGET} h-auto px-2 py-1 text-xs`}
                          onClick={() => toggleReveal(item.employeeId)}
                          data-testid={`hr-vietqr-reveal-${item.employeeId}`}
                        >
                          {revealed ? t('hideAccount') : t('showAccount')}
                        </Button>
                      )}

                      {qr?.ok ? (
                        <div className="flex justify-center pt-1">
                          <div className="w-fit rounded-xl border border-border bg-image-surface p-3 text-foreground dark:text-background">
                            <svg
                              viewBox={qr.viewBox}
                              className="h-36 w-36"
                              role="img"
                              aria-label={t('qrAlt', { name: item.displayName })}
                              shapeRendering="crispEdges"
                              data-testid={`hr-vietqr-svg-${item.employeeId}`}
                            >
                              <path d={qr.d} fill="currentColor" />
                            </svg>
                          </div>
                        </div>
                      ) : (
                        <p className="rounded-md border border-dashed border-border p-2.5 text-xs text-muted-foreground" data-testid={`hr-vietqr-fallback-${item.employeeId}`}>
                          {t(`fallbackHint.${item.status === 'ready' ? 'invalid_account_format' : item.status}`)}
                        </p>
                      )}
                    </div>

                    <label className="flex min-h-11 cursor-pointer items-center gap-2 border-t border-border pt-2.5 text-xs text-foreground">
                      <Checkbox
                        checked={paid}
                        onCheckedChange={() => togglePaid(item.employeeId)}
                        data-testid={`hr-vietqr-paid-${item.employeeId}`}
                      />
                      <span>{t('markPaid')}</span>
                    </label>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
