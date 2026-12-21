// SPDX-License-Identifier: AGPL-3.0-only
// Monthly and quarterly Sales Revenue Targets card (#9551 Slice 2) mounted inside Sales Reports.
// Tracks org-wide and per-rep base-currency quotas against actual won deals and open pipeline.
// Uses exact decimal strings from the server; works 100% with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  vietnamToday,
  zSalesTargetAmount,
  type SalesTargetAttainmentRow,
  type SalesTargetPeriodKind,
  type SalesTargetProgress,
  type SalesTargetScopeKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { parseMoneyInput } from '../lib/money-input.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { CardSkeleton, DataTable, Empty, ErrorText, MoneyText } from './ui.tsx';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Returns the canonical YYYY-MM-01 start date for the current Vietnam month or quarter. */
export function currentTargetPeriodStart(kind: SalesTargetPeriodKind, now: Date = new Date()): string {
  const today = vietnamToday(now);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const startMonth = kind === 'month' ? month : Math.floor((month - 1) / 3) * 3 + 1;
  return `${year}-${pad2(startMonth)}-01`;
}

/** Shifts a canonical YYYY-MM-01 month or quarter start date forward or backward by `delta` periods. */
export function shiftTargetPeriodStart(kind: SalesTargetPeriodKind, periodStart: string, delta: -1 | 1): string {
  const year = Number(periodStart.slice(0, 4));
  const month = Number(periodStart.slice(5, 7));
  const step = kind === 'month' ? delta : delta * 3;
  const dt = new Date(Date.UTC(year, month - 1 + step, 1));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-01`;
}

/** Formats a period label (e.g. "05/2026" or "Q2/2026") for display. */
export function formatTargetPeriodLabel(kind: SalesTargetPeriodKind, periodStart: string): string {
  const year = periodStart.slice(0, 4);
  const month = Number(periodStart.slice(5, 7));
  if (kind === 'month') return `${pad2(month)}/${year}`;
  const quarter = Math.floor((month - 1) / 3) + 1;
  return `Q${quarter}/${year}`;
}

/** Normalizes user-typed amount input via parseMoneyInput() into a non-negative decimal string matching numeric(18,2), or null when invalid. */
export function parseTargetAmountInput(raw: string): string | null {
  const canonical = parseMoneyInput(raw);
  if (canonical === null) return null;
  return zSalesTargetAmount.safeParse(canonical).success ? canonical : null;
}

/** Clamps a decimal-string attainment percentage to an integer 0..100 CSS bar width without money float math. */
export function progressBarWidthPct(attainmentPct: string | null): number {
  if (attainmentPct === null) return 0;
  const intPart = Number(attainmentPct.split('.')[0] ?? '0');
  if (!Number.isFinite(intPart) || intPart <= 0) return 0;
  return Math.min(100, intPart);
}

function attainmentBadgeVariant(attainmentPct: string | null): 'success' | 'brand' | 'warning' | 'outline' {
  if (attainmentPct === null) return 'outline';
  const whole = Number(attainmentPct.split('.')[0] ?? '0');
  if (whole >= 100) return 'success';
  if (whole >= 60) return 'brand';
  return 'warning';
}

function attainmentBarClass(attainmentPct: string | null): string {
  if (attainmentPct === null) return 'bg-muted';
  const whole = Number(attainmentPct.split('.')[0] ?? '0');
  if (whole >= 100) return 'bg-success';
  if (whole >= 60) return 'bg-primary';
  return 'bg-warning';
}

function SalesTargetForm({
  progress,
  onDone,
}: {
  progress: SalesTargetProgress;
  onDone: () => void;
}) {
  const t = useTranslations('reports.sales.targets');
  const [scopeKind, setScopeKind] = useState<SalesTargetScopeKind>('org');
  const [userId, setUserId] = useState<string>(progress.memberOptions[0]?.userId ?? '');
  const [amountInput, setAmountInput] = useState<string>(progress.org.targetAmount ?? '');

  const parsedAmount = parseTargetAmountInput(amountInput);
  const memberMissing = scopeKind === 'member' && userId === '';
  const invalid = parsedAmount === null || memberMissing;

  const save = useMutation({
    mutationFn: () =>
      client.crm.targets.upsert({
        periodKind: progress.periodKind,
        periodStart: progress.periodStart,
        scopeKind,
        userId: scopeKind === 'member' ? userId : null,
        targetAmount: parsedAmount!,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.targets.progress.key() });
      onDone();
    },
  });

  const handleScopeChange = (nextScope: SalesTargetScopeKind) => {
    setScopeKind(nextScope);
    if (nextScope === 'org') {
      setAmountInput(progress.org.targetAmount ?? '');
    } else {
      const targetUser = userId || (progress.memberOptions[0]?.userId ?? '');
      setUserId(targetUser);
      const existing = progress.members.find((m) => m.userId === targetUser);
      setAmountInput(existing?.targetAmount ?? '');
    }
  };

  const handleMemberChange = (nextUserId: string) => {
    setUserId(nextUserId);
    const existing = progress.members.find((m) => m.userId === nextUserId);
    setAmountInput(existing?.targetAmount ?? '');
  };

  return (
    <div className="space-y-3 rounded-lg border border-border p-3" data-testid="sales-target-form">
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="sales-target-scope" className="text-xs text-subtle-foreground">
            {t('scopeLabel')}
          </Label>
          <NativeSelect
            id="sales-target-scope"
            size="sm"
            className={PHONE_TARGET}
            value={scopeKind}
            onChange={(e) => handleScopeChange(e.target.value as SalesTargetScopeKind)}
            data-testid="sales-target-scope-select"
          >
            <NativeSelectOption value="org">{t('scopeOrg')}</NativeSelectOption>
            <NativeSelectOption value="member">{t('scopeMember')}</NativeSelectOption>
          </NativeSelect>
        </div>

        {scopeKind === 'member' && (
          <div className="space-y-1">
            <Label htmlFor="sales-target-member" className="text-xs text-subtle-foreground">
              {t('memberLabel')}
            </Label>
            <NativeSelect
              id="sales-target-member"
              size="sm"
              className={PHONE_TARGET}
              value={userId}
              onChange={(e) => handleMemberChange(e.target.value)}
              data-testid="sales-target-member-select"
            >
              {progress.memberOptions.map((m) => (
                <NativeSelectOption key={m.userId} value={m.userId}>
                  {m.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}

        <div className="space-y-1">
          <Label htmlFor="sales-target-amount" className="text-xs text-subtle-foreground">
            {t('amountLabel', { currency: progress.currency })}
          </Label>
          <Input
            id="sales-target-amount"
            inputMode="decimal"
            placeholder={progress.currency === 'VND' ? t('amountPlaceholder') : '50000'}
            value={amountInput}
            aria-invalid={amountInput !== '' && parsedAmount === null}
            onChange={(e) => setAmountInput(e.target.value)}
            data-testid="sales-target-amount-input"
          />
        </div>
      </div>

      {amountInput !== '' && parsedAmount === null && <p className="text-xs text-warning">{t('amountInvalid')}</p>}
      {save.error != null && <ErrorText>{errorMessage(save.error)}</ErrorText>}

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          className={PHONE_TARGET}
          loading={save.isPending}
          disabled={invalid || save.isPending}
          onClick={() => save.mutate()}
          data-testid="sales-target-save"
        >
          {t('save')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={PHONE_TARGET}
          disabled={save.isPending}
          onClick={onDone}
          data-testid="sales-target-cancel"
        >
          {t('cancel')}
        </Button>
      </div>
    </div>
  );
}

function OrgTargetSummary({
  row,
  canManage,
  confirmDeleteId,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  deleting,
}: {
  row: SalesTargetAttainmentRow;
  canManage: boolean;
  confirmDeleteId: string | null;
  onRequestDelete: (targetId: string) => void;
  onConfirmDelete: (targetId: string) => void;
  onCancelDelete: () => void;
  deleting: boolean;
}) {
  const t = useTranslations('reports.sales.targets');
  const f = useFormat();
  const widthPct = progressBarWidthPct(row.attainmentPct);

  return (
    <div className="space-y-3" data-testid="sales-target-org-summary">
      <StatStrip columns={4} className="grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          density="compact"
          label={t('orgTarget')}
          value={row.targetAmount !== null ? <MoneyText>{f.money(row.targetAmount, row.currency)}</MoneyText> : t('notSet')}
          hint={
            row.attainmentPct !== null
              ? t('attainmentPct', { pct: row.attainmentPct })
              : undefined
          }
        />
        <StatCard
          density="compact"
          label={t('actualWon')}
          value={<MoneyText>{f.money(row.actualWonAmount, row.currency)}</MoneyText>}
          hint={t('dealCount', { count: row.wonCount })}
        />
        <StatCard
          density="compact"
          label={t('openPipeline')}
          value={<MoneyText>{f.money(row.openPipelineAmount, row.currency)}</MoneyText>}
          hint={t('dealCount', { count: row.openCount })}
        />
        <StatCard
          density="compact"
          label={t('remaining')}
          value={row.remainingAmount !== null ? <MoneyText>{f.money(row.remainingAmount, row.currency)}</MoneyText> : t('dash')}
        />
      </StatStrip>

      {row.targetAmount !== null && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">{t('orgProgressLabel')}</span>
            <div className="flex items-center gap-2">
              <Badge variant={attainmentBadgeVariant(row.attainmentPct)} data-testid="sales-target-org-badge">
                {row.attainmentPct !== null ? t('attainmentPct', { pct: row.attainmentPct }) : t('dash')}
              </Badge>
              {canManage &&
                row.targetId !== null &&
                (confirmDeleteId === row.targetId ? (
                  <div className="inline-flex flex-wrap items-center gap-1">
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      className={PHONE_TARGET}
                      aria-label={t('confirmRemoveOrgAria')}
                      disabled={deleting}
                      onClick={() => onConfirmDelete(row.targetId!)}
                      data-testid="sales-target-org-confirm-delete"
                    >
                      {t('confirmRemove')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={PHONE_TARGET}
                      disabled={deleting}
                      onClick={onCancelDelete}
                      data-testid="sales-target-org-cancel-delete"
                    >
                      {t('cancel')}
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={PHONE_TARGET}
                    aria-label={t('removeOrgAria')}
                    disabled={deleting}
                    onClick={() => onRequestDelete(row.targetId!)}
                    data-testid="sales-target-org-delete"
                  >
                    {t('remove')}
                  </Button>
                ))}
            </div>
          </div>
          <div
            className="h-2 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-label={t('orgProgressLabel')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={widthPct}
          >
            <div className={cn('h-full rounded-full transition-[width] duration-300', attainmentBarClass(row.attainmentPct))} style={{ width: `${widthPct}%` }} />
          </div>
        </div>
      )}
    </div>
  );
}

export function SalesTargetCard() {
  const t = useTranslations('reports.sales.targets');
  const f = useFormat();
  const [periodKind, setPeriodKind] = useState<SalesTargetPeriodKind>('month');
  const [periodStart, setPeriodStart] = useState<string>(() => currentTargetPeriodStart('month'));
  const [editing, setEditing] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const org = useQuery(orpc.org.get.queryOptions());
  const canManage = org.data?.role === 'owner' || org.data?.role === 'admin';

  const progressQuery = useQuery(
    orpc.crm.targets.progress.queryOptions({
      input: { periodKind, periodStart },
    }),
  );

  const removeTarget = useMutation({
    mutationFn: (targetId: string) => client.crm.targets.delete({ targetId }),
    onSuccess: () => {
      setConfirmDeleteId(null);
      void queryClient.invalidateQueries({ queryKey: orpc.crm.targets.progress.key() });
    },
  });

  const handleKindChange = (nextKind: SalesTargetPeriodKind) => {
    setPeriodKind(nextKind);
    setPeriodStart(currentTargetPeriodStart(nextKind));
    setEditing(false);
    setConfirmDeleteId(null);
  };

  const progress = progressQuery.data;
  const periodLabel = formatTargetPeriodLabel(periodKind, periodStart);

  return (
    <Card className="block space-y-4 p-4" data-testid="sales-target-card">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
          <p className="text-xs text-subtle-foreground">{t('hint')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            aria-label={t('periodKindLabel')}
            size="sm"
            className="min-h-11 w-auto md:min-h-8"
            value={periodKind}
            onChange={(e) => handleKindChange(e.target.value as SalesTargetPeriodKind)}
            data-testid="sales-target-period-kind"
          >
            <NativeSelectOption value="month">{t('periodMonth')}</NativeSelectOption>
            <NativeSelectOption value="quarter">{t('periodQuarter')}</NativeSelectOption>
          </NativeSelect>

          <div className="inline-flex items-center gap-1" role="group" aria-label={t('periodNavLabel')}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={`min-w-11 md:min-w-8 ${PHONE_TARGET}`}
              aria-label={t('prevPeriod')}
              onClick={() => {
                setPeriodStart((cur) => shiftTargetPeriodStart(periodKind, cur, -1));
                setEditing(false);
                setConfirmDeleteId(null);
              }}
              data-testid="sales-target-prev"
            >
              ‹
            </Button>
            <span className="min-w-20 text-center text-xs font-medium text-foreground tabular-nums" data-testid="sales-target-period-label">
              {periodLabel}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={`min-w-11 md:min-w-8 ${PHONE_TARGET}`}
              aria-label={t('nextPeriod')}
              onClick={() => {
                setPeriodStart((cur) => shiftTargetPeriodStart(periodKind, cur, 1));
                setEditing(false);
                setConfirmDeleteId(null);
              }}
              data-testid="sales-target-next"
            >
              ›
            </Button>
          </div>

          {canManage && progress && !editing && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => {
                setConfirmDeleteId(null);
                setEditing(true);
              }}
              data-testid="sales-target-edit-button"
            >
              {t('setTarget')}
            </Button>
          )}
        </div>
      </div>

      {progressQuery.error ? (
        <ErrorText>{errorMessage(progressQuery.error)}</ErrorText>
      ) : !progress ? (
        <CardSkeleton />
      ) : (
        <div className="space-y-4">
          {editing && canManage && (
            <SalesTargetForm key={`${progress.periodKind}:${progress.periodStart}`} progress={progress} onDone={() => setEditing(false)} />
          )}

          {removeTarget.error != null && <ErrorText>{errorMessage(removeTarget.error)}</ErrorText>}

          {(progress.otherCurrencyCount ?? 0) > 0 && (
            <p data-testid="sales-target-other-currency-notice" role="status" className="text-xs text-muted-foreground">
              {t('otherCurrencyNotice', {
                currency: progress.currency,
                count: progress.otherCurrencyCount ?? 0,
                currencies: (progress.otherCurrencies ?? []).join(', '),
              })}
            </p>
          )}

          <OrgTargetSummary
            row={progress.org}
            canManage={canManage}
            confirmDeleteId={confirmDeleteId}
            onRequestDelete={setConfirmDeleteId}
            onConfirmDelete={(id) => removeTarget.mutate(id)}
            onCancelDelete={() => setConfirmDeleteId(null)}
            deleting={removeTarget.isPending}
          />

          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-subtle-foreground">{t('memberTargetsHeading')}</h4>
            {progress.members.length === 0 ? (
              <div data-testid="sales-target-members-empty">
                <Empty compact title={t('memberTargetsEmpty')} />
              </div>
            ) : (
              <DataTable
                head={[
                  t('colMember'),
                  t('colTarget'),
                  t('colWon'),
                  t('colOpen'),
                  t('colAttainment'),
                  ...(canManage ? [t('colActions')] : []),
                ]}
                numeric={[1, 2, 3, 4]}
              >
                {progress.members.map((m) => {
                  const memberLabel = m.memberName ?? t('colMember');
                  return (
                    <TableRow key={m.targetId ?? m.userId ?? 'member'} data-testid="sales-target-member-row">
                      <TableCell className="text-sm font-medium text-foreground">{m.memberName ?? t('dash')}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">
                        {m.targetAmount !== null ? f.money(m.targetAmount, m.currency) : t('dash')}
                      </TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{f.money(m.actualWonAmount, m.currency)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">{f.money(m.openPipelineAmount, m.currency)}</TableCell>
                      <TableCell className="text-right text-sm tabular-nums">
                        <Badge variant={attainmentBadgeVariant(m.attainmentPct)}>
                          {m.attainmentPct !== null ? t('attainmentPct', { pct: m.attainmentPct }) : t('dash')}
                        </Badge>
                      </TableCell>
                      {canManage && (
                        <TableCell className="text-right">
                          {m.targetId !== null &&
                            (confirmDeleteId === m.targetId ? (
                              <div className="inline-flex flex-wrap items-center justify-end gap-1">
                                <Button
                                  type="button"
                                  variant="destructive"
                                  size="sm"
                                  className={PHONE_TARGET}
                                  aria-label={t('confirmRemoveMemberAria', { name: memberLabel })}
                                  disabled={removeTarget.isPending}
                                  onClick={() => removeTarget.mutate(m.targetId!)}
                                  data-testid="sales-target-member-confirm-delete"
                                >
                                  {t('confirmRemove')}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className={PHONE_TARGET}
                                  disabled={removeTarget.isPending}
                                  onClick={() => setConfirmDeleteId(null)}
                                  data-testid="sales-target-member-cancel-delete"
                                >
                                  {t('cancel')}
                                </Button>
                              </div>
                            ) : (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className={PHONE_TARGET}
                                aria-label={t('removeMemberAria', { name: memberLabel })}
                                disabled={removeTarget.isPending}
                                onClick={() => setConfirmDeleteId(m.targetId!)}
                                data-testid="sales-target-member-delete"
                              >
                                {t('remove')}
                              </Button>
                            ))}
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })}
              </DataTable>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
