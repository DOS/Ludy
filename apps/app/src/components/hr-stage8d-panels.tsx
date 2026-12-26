// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8D (#5425) modular UI panels for /hr/employees and /hr/my:
// 1. HrOffboardingPanel: SME offboarding checklist, Stage 6C asset & access gates, settlement preview, and PDF minutes.
// 2. HrOneOnOnePanel: manager-employee 1:1 OKR check-in notes + Ly tainted action summary draft with AI-off fallback.
// 3. HrPulseAdminPanel & HrSelfPulseCard: anonymous pulse eNPS surveys with strict >= 5 response privacy threshold.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_OFFBOARDING_AMOUNT_RE,
  HR_OFFBOARDING_TASK_CATEGORIES,
  HR_PULSE_MIN_RESPONSES,
  vietnamMonth,
  vietnamToday,
  type HrAssetClearanceSummaryResult,
  type HrDepartmentView,
  type HrLeaveCarryoverSettleResult,
  type HrOffboardingClearanceRemindResult,
  type HrOffboardingSyncSettlementResult,
  type HrOffboardingTaskCategory,
  type HrOffboardingTaskStatus,
  type HrOneOnOneDraftSummaryResult,
  type HrOneOnOneNoteView,
  type HrPulseThemeSummaryResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { StepUpPrompt } from './two-factor.tsx';
import { Empty, ErrorText, LoadError, TableSkeleton } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import {
  normalizeHrCurrencyInput,
  sanitizeHrMoneyInput,
  useHrCurrency,
} from '../lib/hr-currency.ts';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const QUARTER_RE = /^\d{4}-Q[1-4]$/;

function currentQuarterIso(): string {
  const today = vietnamToday();
  const year = today.slice(0, 4);
  const month = Number(today.slice(5, 7));
  const q = Math.min(4, Math.max(1, Math.ceil(month / 3)));
  return `${year}-Q${q}`;
}

function defaultSurveyCloseDate(): string {
  const base = new Date(`${vietnamToday()}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + 14);
  return base.toISOString().slice(0, 10);
}

function downloadBase64Pdf(filename: string, pdfBase64: string): void {
  const binary = atob(pdfBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const TASK_STATUS_BADGE: Record<HrOffboardingTaskStatus, 'warning' | 'success' | 'outline' | 'secondary'> = {
  pending: 'warning',
  completed: 'success',
  waived: 'outline',
  cancelled: 'secondary',
};

// ============================================================================
// 1. Offboarding Checklist + Settlement Preview + Termination PDF
// ============================================================================

export function HrOffboardingPanel({
  employeeId,
  defaultEndedOn = null,
}: {
  employeeId: string;
  defaultEndedOn?: string | null;
}) {
  const t = useTranslations('hrStage8d.offboarding');
  const ta = useTranslations('hrEmployees.assets');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const { locale } = useLocaleSetting();
  const lang = locale === 'en' ? 'en' : 'vi';

  const [prevEmpId, setPrevEmpId] = useState(employeeId);
  const [targetEndedOn, setTargetEndedOn] = useState(defaultEndedOn ?? vietnamToday());
  const [newTitle, setNewTitle] = useState('');
  const [newCategory, setNewCategory] = useState<HrOffboardingTaskCategory>('handover');
  const [newAmount, setNewAmount] = useState('');
  const [newDueOn, setNewDueOn] = useState('');
  const [newNote, setNewNote] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [confirmTermination, setConfirmTermination] = useState(false);
  const [revokeOnComplete, setRevokeOnComplete] = useState(true);
  const [overrideNote, setOverrideNote] = useState('');
  const [lastPdfSha256, setLastPdfSha256] = useState<string | null>(null);
  const [assetClearanceSummary, setAssetClearanceSummary] = useState<HrAssetClearanceSummaryResult | null>(null);
  const [settleMonth, setSettleMonth] = useState(() => vietnamMonth(new Date()));
  const [settledLeaveResult, setSettledLeaveResult] = useState<HrLeaveCarryoverSettleResult | null>(null);
  const [remindResult, setRemindResult] = useState<HrOffboardingClearanceRemindResult | null>(null);
  const [syncSettlementResult, setSyncSettlementResult] = useState<HrOffboardingSyncSettlementResult | null>(null);

  if (prevEmpId !== employeeId) {
    setPrevEmpId(employeeId);
    setTargetEndedOn(defaultEndedOn ?? vietnamToday());
    setNewTitle('');
    setNewCategory('handover');
    setNewAmount('');
    setNewDueOn('');
    setNewNote('');
    setConfirmRevoke(false);
    setConfirmTermination(false);
    setRevokeOnComplete(true);
    setOverrideNote('');
    setLastPdfSha256(null);
    setAssetClearanceSummary(null);
    setSettleMonth(vietnamMonth(new Date()));
    setSettledLeaveResult(null);
    setRemindResult(null);
    setSyncSettlementResult(null);
  }

  const checklistQ = useQuery({
    ...orpc.hr.offboarding.checklist.queryOptions({
      input: {
        employeeId,
        ...(targetEndedOn ? { endedOn: targetEndedOn } : {}),
      },
    }),
    ...ONCE,
    gcTime: 0,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

  const bootstrapMut = useMutation({
    mutationFn: () =>
      client.hr.offboarding.bootstrap({
        employeeId,
        ...(targetEndedOn ? { endedOn: targetEndedOn } : {}),
      }),
    onSuccess: () => void refresh(),
  });

  const parsedNewAmount =
    newAmount.trim() === '' ? '' : normalizeHrCurrencyInput(newAmount, orgCurrency, locale, 2);

  const addTaskMut = useMutation({
    mutationFn: () =>
      client.hr.offboarding.addTask({
        employeeId,
        title: newTitle.trim(),
        category: newCategory,
        settlementAmount: parsedNewAmount || null,
        dueOn: newDueOn || null,
        note: newNote.trim() || null,
      }),
    onSuccess: () => {
      setNewTitle('');
      setNewAmount('');
      setNewDueOn('');
      setNewNote('');
      void refresh();
    },
  });

  const updateTaskMut = useMutation({
    mutationFn: (vars: { taskId: string; status: HrOffboardingTaskStatus }) =>
      client.hr.offboarding.updateTask(vars),
    onSuccess: () => void refresh(),
  });

  const revokeAccessMut = useMutation({
    mutationFn: () =>
      client.hr.offboarding.revokeAccess({
        employeeId,
        confirmRevoke: true,
      }),
    onSuccess: () => {
      setConfirmRevoke(false);
      void refresh();
    },
  });

  const completeTerminationMut = useMutation({
    mutationFn: () =>
      client.hr.offboarding.completeTermination({
        employeeId,
        endedOn: targetEndedOn,
        confirmTermination: true,
        revokeWorkspaceAccess: revokeOnComplete,
        overrideNote: overrideNote.trim() || null,
      }),
    onSuccess: () => {
      setConfirmTermination(false);
      setOverrideNote('');
      void refresh();
    },
  });

  const pdfMut = useMutation({
    mutationFn: () =>
      client.hr.offboarding.pdf({
        employeeId,
        ...(targetEndedOn ? { endedOn: targetEndedOn } : {}),
        includeSignTags: true,
      }),
    onSuccess: (res) => {
      setLastPdfSha256(res.sha256);
      downloadBase64Pdf(res.filename, res.pdfBase64);
    },
  });

  const assetClearanceMut = useMutation({
    mutationFn: () => client.hr.assets.clearanceSummary({ employeeId, lang }),
    onSuccess: (res) => setAssetClearanceSummary(res),
  });

  const settleOffboardingLeaveMut = useMutation({
    mutationFn: () =>
      client.hr.payroll.leave.carryover.settleOffboarding({
        employeeId,
        ...(targetEndedOn ? { endedOn: targetEndedOn } : {}),
        adjustmentMonth: settleMonth.trim(),
      }),
    onSuccess: (res) => {
      setSettledLeaveResult(res);
      void refresh();
    },
  });

  const clearanceRemindMut = useMutation({
    mutationFn: () =>
      client.hr.offboarding.clearanceRemind({
        employeeId,
        targets: 'both',
      }),
    onSuccess: (res) => {
      setRemindResult(res);
    },
  });

  const syncSettlementMut = useMutation({
    mutationFn: (payrollRunId: string) =>
      client.hr.offboarding.syncFinalSettlement({
        employeeId,
        payrollRunId,
        ...(targetEndedOn ? { endedOn: targetEndedOn } : {}),
        includeUnusedLeave: true,
        includeSeverance: true,
      }),
    onSuccess: (res) => {
      setSyncSettlementResult(res);
      void refresh();
    },
  });

  const amountValid =
    newAmount.trim() === '' || (parsedNewAmount !== '' && HR_OFFBOARDING_AMOUNT_RE.test(parsedNewAmount));
  const canAddTask = newTitle.trim().length > 0 && amountValid && !addTaskMut.isPending;

  const handleAddTask = (ev: FormEvent) => {
    ev.preventDefault();
    if (!canAddTask) return;
    addTaskMut.mutate();
  };

  const view = checklistQ.data;
  const stepUpTarget = isStepUpRequired(revokeAccessMut.error)
    ? 'revoke'
    : isStepUpRequired(completeTerminationMut.error)
      ? 'complete'
      : null;
  const mutationError =
    bootstrapMut.error ??
    addTaskMut.error ??
    updateTaskMut.error ??
    revokeAccessMut.error ??
    completeTerminationMut.error ??
    pdfMut.error ??
    assetClearanceMut.error ??
    settleOffboardingLeaveMut.error ??
    clearanceRemindMut.error ??
    syncSettlementMut.error;

  return (
    <Card className="space-y-4 p-4" data-testid="hr-offboarding-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="text-sm font-semibold text-foreground">{t('title')}</h4>
          <p className="mt-0.5 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={bootstrapMut.isPending}
            onClick={() => bootstrapMut.mutate()}
            data-testid="hr-offboarding-bootstrap"
          >
            {t('bootstrapBtn')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={pdfMut.isPending}
            onClick={() => pdfMut.mutate()}
            data-testid="hr-offboarding-pdf"
          >
            {t('downloadPdfBtn')}
          </Button>
        </div>
      </div>

      {lastPdfSha256 && (
        <p className="text-xs text-muted-foreground" data-testid="hr-offboarding-pdf-sha">
          {t('pdfReadyMeta', { sha: lastPdfSha256.slice(0, 12) })}
        </p>
      )}

      {checklistQ.isPending ? (
        <TableSkeleton columns={4} rows={3} />
      ) : checklistQ.error ? (
        <ErrorText>{errorMessage(checklistQ.error)}</ErrorText>
      ) : view ? (
        <>
          <div className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <div className="text-xs text-muted-foreground">{t('settlementLeaveLabel')}</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                {f.money(view.settlement.estimatedLeavePayoutAmount)}
              </div>
              <div className="text-xs text-subtle-foreground">
                {t('unusedLeaveMeta', { days: view.settlement.unusedLeaveDays })}
              </div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t('settlementSeveranceLabel')}</div>
              <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                {f.money(view.settlement.severanceAmount)}
              </div>
              <div className="text-xs text-subtle-foreground">{t('statutoryPreviewHint')}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t('settlementTotalLabel')}</div>
              <div
                className="mt-0.5 text-sm font-semibold tabular-nums text-foreground"
                data-testid="hr-offboarding-settlement-total"
              >
                {f.money(view.settlement.totalEstimatedSettlementAmount)}
              </div>
              <div className="text-xs text-subtle-foreground">
                {t('asOfDateMeta', { date: view.settlement.asOfDate })}
              </div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t('readinessLabel')}</div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <Badge variant={view.readyToCompleteTermination ? 'success' : 'warning'}>
                  {view.readyToCompleteTermination
                    ? t('readyBadge')
                    : t('pendingBadge', { count: String(view.pendingTasksCount) })}
                </Badge>
                {view.unreturnedAssetsCount > 0 && (
                  <Badge variant="warning" data-testid="hr-offboarding-assets-warning">
                    {t('unreturnedAssetsBadge', { count: String(view.unreturnedAssetsCount) })}
                  </Badge>
                )}
              </div>
            </div>
          </div>

          <div className="space-y-3 rounded-md border p-3" data-testid="hr-offboarding-pre-exit-readiness">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-foreground">{t('preExitReadinessTitle')}</div>
              <Badge
                variant={view.preExitReadiness.blockingItemsCount === 0 ? 'success' : 'warning'}
                className="h-auto max-w-full py-1 text-left whitespace-normal tabular-nums"
                data-testid="hr-offboarding-blocking-badge"
              >
                {view.preExitReadiness.blockingItemsCount === 0
                  ? t('preExitClearBadge')
                  : t('preExitBlockingBadge', {
                      count: f.number(view.preExitReadiness.blockingItemsCount),
                    })}
              </Badge>
            </div>
            <div className="flex flex-wrap gap-1.5" data-testid="hr-offboarding-blocker-counts">
              <Badge
                variant={view.preExitReadiness.unreturnedAssetsCount > 0 ? 'warning' : 'outline'}
                className="tabular-nums"
                data-testid="hr-offboarding-blocker-assets"
              >
                {t('blockerAssets', { count: f.number(view.preExitReadiness.unreturnedAssetsCount) })}
              </Badge>
              <Badge
                variant={view.preExitReadiness.pendingLeaveRequestsCount > 0 ? 'warning' : 'outline'}
                className="tabular-nums"
                data-testid="hr-offboarding-blocker-leave"
              >
                {t('blockerLeave', { count: f.number(view.preExitReadiness.pendingLeaveRequestsCount) })}
              </Badge>
              <Badge
                variant={view.preExitReadiness.pendingAttendanceCorrectionsCount > 0 ? 'warning' : 'outline'}
                className="tabular-nums"
                data-testid="hr-offboarding-blocker-corrections"
              >
                {t('blockerCorrections', {
                  count: f.number(view.preExitReadiness.pendingAttendanceCorrectionsCount),
                })}
              </Badge>
              <Badge
                variant={view.preExitReadiness.unconfirmedTimesheetsCount > 0 ? 'warning' : 'outline'}
                className="tabular-nums"
                data-testid="hr-offboarding-blocker-timesheets"
              >
                {t('blockerTimesheets', {
                  count: f.number(view.preExitReadiness.unconfirmedTimesheetsCount),
                })}
              </Badge>
              <Badge
                variant={view.preExitReadiness.openSalaryAdvancesCount > 0 ? 'warning' : 'outline'}
                className="h-auto max-w-full py-1 text-left whitespace-normal tabular-nums"
                data-testid="hr-offboarding-blocker-advances"
              >
                {t('blockerAdvances', {
                  count: f.number(view.preExitReadiness.openSalaryAdvancesCount),
                  amount: f.money(view.preExitReadiness.openSalaryAdvanceAmount),
                })}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal max-sm:py-2 max-sm:text-left"
                disabled={view.preExitReadiness.blockingItemsCount === 0 || clearanceRemindMut.isPending}
                loading={clearanceRemindMut.isPending}
                onClick={() => clearanceRemindMut.mutate()}
                data-testid="hr-offboarding-clearance-remind-btn"
              >
                {t('clearanceRemindBtn')}
              </Button>
              {view.preExitReadiness.draftPayroll && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal max-sm:py-2 max-sm:text-left"
                  disabled={view.preExitReadiness.draftPayroll.lineId === null || syncSettlementMut.isPending}
                  loading={syncSettlementMut.isPending}
                  onClick={() => syncSettlementMut.mutate(view.preExitReadiness.draftPayroll!.payrollId)}
                  data-testid="hr-offboarding-sync-settlement-btn"
                >
                  {t('syncSettlementBtn')}
                </Button>
              )}
              {view.preExitReadiness.draftPayroll && (
                <Badge variant="secondary" className="tabular-nums" data-testid="hr-offboarding-draft-payroll-badge">
                  {t('draftPayrollMeta', { month: view.preExitReadiness.draftPayroll.month })}
                </Badge>
              )}
            </div>
            {remindResult && (
              <Badge
                variant={remindResult.queuedCount > 0 ? 'success' : 'secondary'}
                className="h-auto max-w-full py-1 text-left whitespace-normal tabular-nums"
                data-testid="hr-offboarding-remind-result"
              >
                {t('clearanceRemindDone', {
                  queued: f.number(remindResult.queuedCount),
                  deduped: f.number(remindResult.deduplicatedCount),
                  skipped: f.number(remindResult.skippedNoOptInCount),
                })}
              </Badge>
            )}
            {syncSettlementResult && (
              <Badge
                variant="success"
                className="h-auto max-w-full py-1 text-left whitespace-normal tabular-nums"
                data-testid="hr-offboarding-sync-settlement-done"
              >
                {t('syncSettlementDone', {
                  month: syncSettlementResult.month,
                  amount: f.money(syncSettlementResult.syncedTotalAmount),
                })}
              </Badge>
            )}
            {view.preExitReadiness.draftPayroll === null ? (
              <p className="text-xs text-muted-foreground" data-testid="hr-offboarding-no-draft-payroll">
                {t('noDraftPayrollHint', { month: view.settlement.asOfDate.slice(0, 7) })}
              </p>
            ) : view.preExitReadiness.draftPayroll.lineId === null ? (
              <p className="text-xs text-muted-foreground" data-testid="hr-offboarding-missing-draft-line">
                {t('missingDraftLineHint', { month: view.preExitReadiness.draftPayroll.month })}
              </p>
            ) : null}
          </div>

          {Number(view.settlement.unusedLeaveDays) > 0 && Number(view.settlement.estimatedLeavePayoutAmount) > 0 && (
            <div className="flex flex-wrap items-end justify-between gap-3 rounded-md border p-3" data-testid="hr-offboarding-leave-settle-box">
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                  <Label htmlFor={`hr-offboarding-settle-month-${employeeId}`} className="text-xs text-muted-foreground">
                    {t('settleLeaveMonthLabel')}
                  </Label>
                  <Input
                    id={`hr-offboarding-settle-month-${employeeId}`}
                    type="month"
                    className="max-md:min-h-11"
                    value={settleMonth}
                    onChange={(ev) => setSettleMonth(ev.target.value)}
                    data-testid="hr-offboarding-settle-month"
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  disabled={!/^\d{4}-(0[1-9]|1[0-2])$/.test(settleMonth.trim()) || Boolean(settledLeaveResult)}
                  loading={settleOffboardingLeaveMut.isPending}
                  onClick={() => settleOffboardingLeaveMut.mutate()}
                  data-testid="hr-offboarding-settle-leave-btn"
                >
                  {t('settleLeaveBtn')}
                </Button>
              </div>
              {settledLeaveResult && (
                <Badge variant="success" data-testid="hr-offboarding-settle-leave-done">
                  {t('settleLeaveDone', {
                    days: settledLeaveResult.payoutDays,
                    amount: f.money(settledLeaveResult.payoutAmount),
                    month: settledLeaveResult.adjustmentMonth,
                  })}
                </Badge>
              )}
            </div>
          )}

          {view.assets.length > 0 && (
            <div className="space-y-2 rounded-md border p-3" data-testid="hr-offboarding-assets-gate">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  {t('assetsClearanceTitle', { count: String(view.unreturnedAssetsCount) })}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={assetClearanceMut.isPending}
                  onClick={() => assetClearanceMut.mutate()}
                  data-testid="hr-offboarding-assets-ly-btn"
                >
                  {ta('lySummaryBtn')}
                </Button>
              </div>
              {assetClearanceSummary && (
                <p className="rounded bg-muted/30 p-2 text-xs text-foreground" data-testid="hr-offboarding-assets-ly-summary">
                  {assetClearanceSummary.summary}
                </p>
              )}
              <div className="flex flex-wrap gap-1.5 text-xs">
                {view.assets.map((asset) => (
                  <Badge
                    key={asset.id}
                    variant={asset.status === 'assigned' ? 'warning' : 'outline'}
                    className="h-auto max-w-full py-1 text-left whitespace-normal"
                    data-testid="hr-offboarding-asset-badge"
                  >
                    {`${asset.assetCode} - ${asset.assetName} (${ta(`statuses.${asset.status}`)})`}
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {view.linkedUserId && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3" data-testid="hr-offboarding-access-box">
              <div className="space-y-1">
                <div className="text-sm font-medium text-foreground">
                  {t('linkedAccountTitle', { name: view.linkedMemberName ?? view.linkedUserId })}
                </div>
                <label className={cn('flex items-center gap-2 text-xs text-muted-foreground', PHONE_TARGET)}>
                  <Checkbox
                    checked={confirmRevoke}
                    onCheckedChange={(checked) => setConfirmRevoke(checked === true)}
                    data-testid="hr-offboarding-confirm-revoke"
                  />
                  <span>{t('confirmRevokeCheckbox')}</span>
                </label>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                disabled={!confirmRevoke}
                loading={revokeAccessMut.isPending}
                onClick={() => revokeAccessMut.mutate()}
                data-testid="hr-offboarding-revoke-btn"
              >
                {t('revokeAccessBtn')}
              </Button>
            </div>
          )}

          {view.tasks.length === 0 ? (
            <Empty title={t('emptyTasksTitle')} hint={t('emptyTasksHint')} />
          ) : (
            <div className="space-y-2" data-testid="hr-offboarding-task-list">
              {view.tasks.map((task) => (
                <div
                  key={task.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"
                  data-testid="hr-offboarding-task-row"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-foreground">{task.title}</span>
                      <Badge variant="secondary">{t(`categories.${task.category}`)}</Badge>
                      <Badge variant={TASK_STATUS_BADGE[task.status]}>{t(`statuses.${task.status}`)}</Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                      {task.linkedAssetLabel && (
                        <span>
                          {t('linkedAssetMeta', {
                            asset: task.linkedAssetLabel,
                            status: task.linkedAssetStatus ?? '',
                          })}
                        </span>
                      )}
                      {task.settlementAmount && (
                        <span className="tabular-nums">
                          {t('taskAmountMeta', { amount: f.money(task.settlementAmount) })}
                        </span>
                      )}
                      {task.dueOn && <span>{t('dueOnMeta', { date: task.dueOn })}</span>}
                      {task.note && <span>{task.note}</span>}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {task.status !== 'completed' && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        aria-label={`${t('markCompletedBtn')}: ${task.title}`}
                        disabled={updateTaskMut.isPending}
                        onClick={() => updateTaskMut.mutate({ taskId: task.id, status: 'completed' })}
                        data-testid="hr-offboarding-task-complete"
                      >
                        {t('markCompletedBtn')}
                      </Button>
                    )}
                    {task.status === 'pending' && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        aria-label={`${t('markWaivedBtn')}: ${task.title}`}
                        disabled={updateTaskMut.isPending}
                        onClick={() => updateTaskMut.mutate({ taskId: task.id, status: 'waived' })}
                        data-testid="hr-offboarding-task-waive"
                      >
                        {t('markWaivedBtn')}
                      </Button>
                    )}
                    {(task.status === 'completed' || task.status === 'waived') && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        aria-label={`${t('reopenTaskBtn')}: ${task.title}`}
                        disabled={updateTaskMut.isPending}
                        onClick={() => updateTaskMut.mutate({ taskId: task.id, status: 'pending' })}
                      >
                        {t('reopenTaskBtn')}
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          <form onSubmit={handleAddTask} className="space-y-3 rounded-md border bg-muted/10 p-3">
            <div className="text-xs font-semibold text-foreground">{t('addTaskHeading')}</div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor={`offb-title-${employeeId}`}>{t('taskTitleLabel')}</Label>
                <Input
                  id={`offb-title-${employeeId}`}
                  className={PHONE_TARGET}
                  maxLength={240}
                  placeholder={t('taskTitlePlaceholder')}
                  value={newTitle}
                  onChange={(ev) => setNewTitle(ev.target.value)}
                  data-testid="hr-offboarding-new-title"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`offb-cat-${employeeId}`}>{t('taskCategoryLabel')}</Label>
                <NativeSelect
                  id={`offb-cat-${employeeId}`}
                  className={PHONE_SELECT_TARGET}
                  value={newCategory}
                  onChange={(ev) => setNewCategory(ev.target.value as HrOffboardingTaskCategory)}
                >
                  {HR_OFFBOARDING_TASK_CATEGORIES.map((cat) => (
                    <NativeSelectOption key={cat} value={cat}>
                      {t(`categories.${cat}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`offb-amt-${employeeId}`}>{t('taskAmountLabel', { currency: orgCurrency })}</Label>
                <Input
                  id={`offb-amt-${employeeId}`}
                  className={PHONE_TARGET}
                  inputMode="decimal"
                  placeholder="0"
                  value={newAmount}
                  aria-invalid={!amountValid || undefined}
                  onChange={(ev) => setNewAmount(sanitizeHrMoneyInput(ev.target.value))}
                />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor={`offb-due-${employeeId}`}>{t('taskDueOnLabel')}</Label>
                <Input
                  id={`offb-due-${employeeId}`}
                  type="date"
                  className={PHONE_TARGET}
                  value={newDueOn}
                  onChange={(ev) => setNewDueOn(ev.target.value)}
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor={`offb-note-${employeeId}`}>{t('taskNoteLabel')}</Label>
                <Input
                  id={`offb-note-${employeeId}`}
                  className={PHONE_TARGET}
                  maxLength={1000}
                  placeholder={t('taskNotePlaceholder')}
                  value={newNote}
                  onChange={(ev) => setNewNote(ev.target.value)}
                />
              </div>
            </div>
            <Button
              type="submit"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              disabled={!canAddTask}
              loading={addTaskMut.isPending}
              data-testid="hr-offboarding-add-btn"
            >
              {t('addTaskBtn')}
            </Button>
          </form>

          {view.employeeStatus === 'active' && (
            <div className="space-y-3 rounded-md border p-3" data-testid="hr-offboarding-complete-box">
              <div className="text-xs font-semibold text-foreground">{t('completeSectionTitle')}</div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`offb-ended-${employeeId}`}>{t('endedOnLabel')}</Label>
                  <Input
                    id={`offb-ended-${employeeId}`}
                    type="date"
                    className={PHONE_TARGET}
                    value={targetEndedOn}
                    onChange={(ev) => setTargetEndedOn(ev.target.value)}
                    data-testid="hr-offboarding-ended-on"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`offb-override-${employeeId}`}>{t('overrideNoteLabel')}</Label>
                  <Input
                    id={`offb-override-${employeeId}`}
                    className={PHONE_TARGET}
                    maxLength={1000}
                    placeholder={t('overrideNotePlaceholder')}
                    value={overrideNote}
                    onChange={(ev) => setOverrideNote(ev.target.value)}
                    data-testid="hr-offboarding-override-note"
                  />
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <label className={cn('flex items-center gap-2 text-xs text-muted-foreground', PHONE_TARGET)}>
                  <Checkbox
                    checked={revokeOnComplete}
                    onCheckedChange={(checked) => setRevokeOnComplete(checked === true)}
                  />
                  <span>{t('revokeOnCompleteCheckbox')}</span>
                </label>
                <label className={cn('flex items-center gap-2 text-xs text-foreground', PHONE_TARGET)}>
                  <Checkbox
                    checked={confirmTermination}
                    onCheckedChange={(checked) => setConfirmTermination(checked === true)}
                    data-testid="hr-offboarding-confirm-termination"
                  />
                  <span>{t('confirmTerminationCheckbox')}</span>
                </label>
              </div>
              <Button
                type="button"
                size="sm"
                className={PHONE_TARGET}
                disabled={!confirmTermination || !targetEndedOn}
                loading={completeTerminationMut.isPending}
                onClick={() => completeTerminationMut.mutate()}
                data-testid="hr-offboarding-complete-btn"
              >
                {t('completeTerminationBtn')}
              </Button>
            </div>
          )}
        </>
      ) : null}

      {stepUpTarget && (
        <StepUpPrompt
          action={t(stepUpTarget === 'revoke' ? 'stepUpRevokeAction' : 'stepUpCompleteAction')}
          onVerified={() => {
            if (stepUpTarget === 'revoke') {
              revokeAccessMut.mutate();
            } else {
              completeTerminationMut.mutate();
            }
          }}
          onCancel={() => {
            revokeAccessMut.reset();
            completeTerminationMut.reset();
          }}
        />
      )}

      {mutationError && !isStepUpRequired(mutationError) && (
        <ErrorText>{errorMessage(mutationError)}</ErrorText>
      )}
    </Card>
  );
}

// ============================================================================
// 2. Manager-Employee 1:1 OKR Check-in Notes + Ly Action Summary
// ============================================================================

export function HrOneOnOnePanel({ mode }: { mode: 'manager' | 'self' }) {
  const t = useTranslations('hrStage8d.oneOnOne');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const lang = locale === 'en' ? 'en' : 'vi';

  const [filterEmployeeId, setFilterEmployeeId] = useState('');
  const [composerOpen, setComposerOpen] = useState(false);
  const [employeeId, setEmployeeId] = useState('');
  const [noteDate, setNoteDate] = useState(vietnamToday());
  const [quarter, setQuarter] = useState(currentQuarterIso());
  const [okrObjectiveId, setOkrObjectiveId] = useState('');
  const [discussionNotes, setDiscussionNotes] = useState('');
  const [summary, setSummary] = useState('');
  const [actionItems, setActionItems] = useState('');
  const [employeeReflection, setEmployeeReflection] = useState('');
  const [draftResult, setDraftResult] = useState<HrOneOnOneDraftSummaryResult | null>(null);

  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editSummary, setEditSummary] = useState('');
  const [editActionItems, setEditActionItems] = useState('');
  const [editReflection, setEditReflection] = useState('');

  const listQ = useQuery({
    ...orpc.hr.oneOnOne.list.queryOptions({
      input: filterEmployeeId ? { employeeId: filterEmployeeId } : {},
    }),
    ...ONCE,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

  const participants = listQ.data?.participants ?? [];
  const objectives = listQ.data?.objectives ?? [];
  const effectiveEmployeeId = employeeId || participants[0]?.id || '';

  const draftMut = useMutation({
    mutationFn: () =>
      client.hr.oneOnOne.draftSummary({
        employeeId: effectiveEmployeeId,
        okrObjectiveId: okrObjectiveId || null,
        ...(QUARTER_RE.test(quarter.trim()) ? { quarter: quarter.trim() } : {}),
        ...(discussionNotes.trim() ? { discussionNotes: discussionNotes.trim() } : {}),
        lang,
      }),
    onSuccess: (res) => {
      setDraftResult(res);
      setSummary(res.summaryDraft);
      setActionItems(res.actionItemsDraft);
    },
  });

  const createMut = useMutation({
    mutationFn: () =>
      client.hr.oneOnOne.create({
        employeeId: effectiveEmployeeId,
        noteDate,
        summary: summary.trim(),
        okrObjectiveId: okrObjectiveId || null,
        quarter: QUARTER_RE.test(quarter.trim()) ? quarter.trim() : null,
        actionItems: actionItems.trim() || null,
        employeeReflection: employeeReflection.trim() || null,
      }),
    onSuccess: () => {
      setSummary('');
      setActionItems('');
      setEmployeeReflection('');
      setDiscussionNotes('');
      setDraftResult(null);
      setComposerOpen(false);
      void refresh();
    },
  });

  const updateMut = useMutation({
    mutationFn: (note: HrOneOnOneNoteView) =>
      client.hr.oneOnOne.update({
        noteId: note.id,
        ...(note.canEditSummary
          ? {
              summary: editSummary.trim(),
              actionItems: editActionItems.trim() || null,
            }
          : {}),
        employeeReflection: editReflection.trim() || null,
      }),
    onSuccess: () => {
      setEditingNoteId(null);
      void refresh();
    },
  });

  const startEditing = (note: HrOneOnOneNoteView) => {
    setEditingNoteId(note.id);
    setEditSummary(note.summary);
    setEditActionItems(note.actionItems ?? '');
    setEditReflection(note.employeeReflection ?? '');
  };

  const handleCreate = (ev: FormEvent) => {
    ev.preventDefault();
    if (!effectiveEmployeeId || !noteDate || summary.trim().length === 0) return;
    createMut.mutate();
  };

  const quarterValid = quarter.trim() === '' || QUARTER_RE.test(quarter.trim());
  const canSaveNew =
    Boolean(effectiveEmployeeId) &&
    Boolean(noteDate) &&
    quarterValid &&
    summary.trim().length > 0 &&
    !createMut.isPending;

  return (
    <Card className="mb-6 space-y-4 p-4" data-testid={`hr-one-on-one-panel-${mode}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {participants.length > 1 && (
            <div className="min-w-[180px]">
              <NativeSelect
                aria-label={t('filterEmployeeAria')}
                className={PHONE_SELECT_TARGET}
                value={filterEmployeeId}
                onChange={(ev) => setFilterEmployeeId(ev.target.value)}
                data-testid="hr-one-on-one-filter-employee"
              >
                <NativeSelectOption value="">{t('allParticipants')}</NativeSelectOption>
                {participants.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.displayName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          {participants.length > 0 && (
            <Button
              type="button"
              variant={composerOpen ? 'secondary' : 'outline'}
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setComposerOpen((v) => !v)}
              data-testid="hr-one-on-one-toggle-composer"
            >
              {composerOpen ? t('closeComposerBtn') : t('newNoteBtn')}
            </Button>
          )}
        </div>
      </div>

      {composerOpen && participants.length > 0 && (
        <form onSubmit={handleCreate} className="space-y-3 rounded-md border bg-muted/20 p-3" data-testid="hr-one-on-one-form">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor={`oo-emp-${mode}`}>{t('participantLabel')}</Label>
              <NativeSelect
                id={`oo-emp-${mode}`}
                className={PHONE_SELECT_TARGET}
                value={effectiveEmployeeId}
                onChange={(ev) => {
                  setEmployeeId(ev.target.value);
                  setDraftResult(null);
                }}
                data-testid="hr-one-on-one-employee"
              >
                {participants.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.displayName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`oo-date-${mode}`}>{t('noteDateLabel')}</Label>
              <Input
                id={`oo-date-${mode}`}
                type="date"
                className={PHONE_TARGET}
                value={noteDate}
                onChange={(ev) => setNoteDate(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`oo-quarter-${mode}`}>{t('quarterLabel')}</Label>
              <Input
                id={`oo-quarter-${mode}`}
                className={PHONE_TARGET}
                placeholder="2026-Q4"
                value={quarter}
                onChange={(ev) => setQuarter(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`oo-okr-${mode}`}>{t('linkedOkrLabel')}</Label>
              <NativeSelect
                id={`oo-okr-${mode}`}
                className={PHONE_SELECT_TARGET}
                value={okrObjectiveId}
                onChange={(ev) => {
                  setOkrObjectiveId(ev.target.value);
                  setDraftResult(null);
                }}
                data-testid="hr-one-on-one-okr"
              >
                <NativeSelectOption value="">{t('noLinkedOkr')}</NativeSelectOption>
                {objectives.map((obj) => (
                  <NativeSelectOption key={obj.id} value={obj.id}>
                    {`${obj.quarter} - ${obj.title} (${f.decimal(obj.progressPct, 2)}%)`}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor={`oo-raw-${mode}`}>{t('discussionScratchLabel')}</Label>
            <Input
              id={`oo-raw-${mode}`}
              className={PHONE_TARGET}
              maxLength={1500}
              placeholder={t('discussionScratchPlaceholder')}
              value={discussionNotes}
              onChange={(ev) => setDiscussionNotes(ev.target.value)}
              data-testid="hr-one-on-one-scratch"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              disabled={!effectiveEmployeeId}
              loading={draftMut.isPending}
              onClick={() => draftMut.mutate()}
              data-testid="hr-one-on-one-ly-draft"
            >
              {t('lyDraftBtn')}
            </Button>
            {draftResult && (
              <>
                <Badge variant={draftResult.status === 'used' ? 'proposal' : 'outline'} data-testid="hr-one-on-one-ai-badge">
                  {t(`aiStates.${draftResult.status}`)}
                </Badge>
                {draftResult.status === 'used' && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setSummary(draftResult.deterministicSummary);
                      setActionItems(draftResult.deterministicActionItems);
                    }}
                  >
                    {t('useDeterministicBtn')}
                  </Button>
                )}
              </>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`oo-summary-${mode}`}>{t('summaryLabel')}</Label>
              <Textarea
                id={`oo-summary-${mode}`}
                className={PHONE_TARGET}
                rows={3}
                maxLength={2000}
                placeholder={t('summaryPlaceholder')}
                value={summary}
                onChange={(ev) => setSummary(ev.target.value)}
                data-testid="hr-one-on-one-summary"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`oo-actions-${mode}`}>{t('actionItemsLabel')}</Label>
              <Textarea
                id={`oo-actions-${mode}`}
                className={PHONE_TARGET}
                rows={3}
                maxLength={2000}
                placeholder={t('actionItemsPlaceholder')}
                value={actionItems}
                onChange={(ev) => setActionItems(ev.target.value)}
                data-testid="hr-one-on-one-actions"
              />
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor={`oo-refl-${mode}`}>{t('reflectionLabel')}</Label>
            <Textarea
              id={`oo-refl-${mode}`}
              className={PHONE_TARGET}
              rows={2}
              maxLength={2000}
              placeholder={t('reflectionPlaceholder')}
              value={employeeReflection}
              onChange={(ev) => setEmployeeReflection(ev.target.value)}
              data-testid="hr-one-on-one-reflection"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              disabled={!canSaveNew}
              loading={createMut.isPending}
              data-testid="hr-one-on-one-save"
            >
              {t('saveNoteBtn')}
            </Button>
          </div>

          {(draftMut.error || createMut.error) && (
            <ErrorText>{errorMessage(draftMut.error ?? createMut.error)}</ErrorText>
          )}
        </form>
      )}

      {listQ.isPending ? (
        <TableSkeleton columns={3} rows={2} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : (listQ.data?.notes.length ?? 0) === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <div className="space-y-3" data-testid="hr-one-on-one-list">
          {listQ.data!.notes.map((note) => {
            const isEditing = editingNoteId === note.id;
            return (
              <div key={note.id} className="space-y-2 rounded-md border p-3" data-testid="hr-one-on-one-row">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-foreground">{note.employeeName}</span>
                    <span className="text-xs text-muted-foreground tabular-nums">{note.noteDate}</span>
                    {note.quarter && <Badge variant="secondary">{note.quarter}</Badge>}
                    {note.okrObjectiveTitle && (
                      <Badge variant="outline">
                        {`${note.okrObjectiveTitle}${note.okrObjectiveProgressPct ? ` (${f.decimal(note.okrObjectiveProgressPct, 2)}%)` : ''}`}
                      </Badge>
                    )}
                  </div>
                  {(note.canEditSummary || note.canEditReflection) && !isEditing && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={PHONE_TARGET}
                      aria-label={`${t('editNoteBtn')}: ${note.employeeName} ${note.noteDate}`}
                      onClick={() => startEditing(note)}
                      data-testid="hr-one-on-one-edit"
                    >
                      {t('editNoteBtn')}
                    </Button>
                  )}
                </div>

                {note.managerName && (
                  <div className="text-xs text-subtle-foreground">
                    {t('managerMeta', { name: note.managerName })}
                  </div>
                )}

                {isEditing ? (
                  <div className="space-y-3 pt-1">
                    {note.canEditSummary && (
                      <>
                        <div className="space-y-1">
                          <Label htmlFor={`oo-edit-sum-${note.id}`}>{t('summaryLabel')}</Label>
                          <Textarea
                            id={`oo-edit-sum-${note.id}`}
                            className={PHONE_TARGET}
                            rows={3}
                            maxLength={2000}
                            value={editSummary}
                            onChange={(ev) => setEditSummary(ev.target.value)}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`oo-edit-act-${note.id}`}>{t('actionItemsLabel')}</Label>
                          <Textarea
                            id={`oo-edit-act-${note.id}`}
                            className={PHONE_TARGET}
                            rows={2}
                            maxLength={2000}
                            value={editActionItems}
                            onChange={(ev) => setEditActionItems(ev.target.value)}
                          />
                        </div>
                      </>
                    )}
                    {note.canEditReflection && (
                      <div className="space-y-1">
                        <Label htmlFor={`oo-edit-ref-${note.id}`}>{t('reflectionLabel')}</Label>
                        <Textarea
                          id={`oo-edit-ref-${note.id}`}
                          className={PHONE_TARGET}
                          rows={2}
                          maxLength={2000}
                          value={editReflection}
                          onChange={(ev) => setEditReflection(ev.target.value)}
                          data-testid="hr-one-on-one-edit-reflection"
                        />
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        disabled={note.canEditSummary && editSummary.trim().length === 0}
                        loading={updateMut.isPending}
                        onClick={() => updateMut.mutate(note)}
                        data-testid="hr-one-on-one-save-edit"
                      >
                        {t('saveNoteBtn')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        onClick={() => setEditingNoteId(null)}
                      >
                        {t('cancelBtn')}
                      </Button>
                    </div>
                    {updateMut.error && <ErrorText>{errorMessage(updateMut.error)}</ErrorText>}
                  </div>
                ) : (
                  <div className="space-y-1.5 text-sm">
                    <p className="text-foreground">{note.summary}</p>
                    {note.actionItems && (
                      <p className="text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">{t('actionItemsPrefix')}: </span>
                        {note.actionItems}
                      </p>
                    )}
                    {note.employeeReflection && (
                      <p className="text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">{t('reflectionPrefix')}: </span>
                        {note.employeeReflection}
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

// ============================================================================
// 3. Anonymous Pulse eNPS Admin Panel + Self-Service Pulse Card (>= 5 Gate)
// ============================================================================

export function HrPulseAdminPanel({ departments = [] }: { departments?: readonly HrDepartmentView[] }) {
  const t = useTranslations('hrStage8d.pulse');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const lang = locale === 'en' ? 'en' : 'vi';

  const [composerOpen, setComposerOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [quarter, setQuarter] = useState(currentQuarterIso());
  const [questionPrompt, setQuestionPrompt] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [closesOn, setClosesOn] = useState(defaultSurveyCloseDate());
  const [themeSummaries, setThemeSummaries] = useState<Record<string, HrPulseThemeSummaryResult>>({});

  const surveysQ = useQuery({
    ...orpc.hr.pulse.list.queryOptions({ input: { status: 'all' } }),
    ...ONCE,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

  const createMut = useMutation({
    mutationFn: () =>
      client.hr.pulse.create({
        title: title.trim(),
        quarter: QUARTER_RE.test(quarter.trim()) ? quarter.trim() : null,
        questionPrompt: questionPrompt.trim() || null,
        departmentId: departmentId || null,
        closesOn,
        status: 'open',
      }),
    onSuccess: () => {
      setTitle('');
      setQuestionPrompt('');
      setDepartmentId('');
      setComposerOpen(false);
      void refresh();
    },
  });

  const statusMut = useMutation({
    mutationFn: (vars: { surveyId: string; status: 'open' | 'closed' }) =>
      client.hr.pulse.updateStatus(vars),
    onSuccess: () => void refresh(),
  });

  const themeMut = useMutation({
    mutationFn: (surveyId: string) => client.hr.pulse.themeSummary({ surveyId, lang }),
    onSuccess: (res) => {
      setThemeSummaries((cur) => ({ ...cur, [res.surveyId]: res }));
    },
  });

  const activeDepts = departments.filter((d) => !d.archivedAt);
  const canCreate =
    title.trim().length > 0 &&
    Boolean(closesOn) &&
    (quarter.trim() === '' || QUARTER_RE.test(quarter.trim())) &&
    !createMut.isPending;

  const handleCreate = (ev: FormEvent) => {
    ev.preventDefault();
    if (!canCreate) return;
    createMut.mutate();
  };

  return (
    <Card className="mb-6 space-y-4 p-4" data-testid="hr-pulse-admin-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('adminTitle')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">
            {t('adminSubtitle', { min: String(HR_PULSE_MIN_RESPONSES) })}
          </p>
        </div>
        <Button
          type="button"
          variant={composerOpen ? 'secondary' : 'outline'}
          size="sm"
          className={PHONE_TARGET}
          onClick={() => setComposerOpen((v) => !v)}
          data-testid="hr-pulse-toggle-create"
        >
          {composerOpen ? t('cancelBtn') : t('newSurveyBtn')}
        </Button>
      </div>

      {composerOpen && (
        <form onSubmit={handleCreate} className="space-y-3 rounded-md border bg-muted/20 p-3" data-testid="hr-pulse-create-form">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="pulse-title">{t('surveyTitleLabel')}</Label>
              <Input
                id="pulse-title"
                className={PHONE_TARGET}
                maxLength={240}
                placeholder={t('surveyTitlePlaceholder')}
                value={title}
                onChange={(ev) => setTitle(ev.target.value)}
                data-testid="hr-pulse-title-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="pulse-quarter">{t('quarterLabel')}</Label>
              <Input
                id="pulse-quarter"
                className={PHONE_TARGET}
                placeholder="2026-Q4"
                value={quarter}
                onChange={(ev) => setQuarter(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="pulse-closes">{t('closesOnLabel')}</Label>
              <Input
                id="pulse-closes"
                type="date"
                className={PHONE_TARGET}
                value={closesOn}
                onChange={(ev) => setClosesOn(ev.target.value)}
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="pulse-dept">{t('departmentScopeLabel')}</Label>
              <NativeSelect
                id="pulse-dept"
                className={PHONE_SELECT_TARGET}
                value={departmentId}
                onChange={(ev) => setDepartmentId(ev.target.value)}
              >
                <NativeSelectOption value="">{t('allCompanyScope')}</NativeSelectOption>
                {activeDepts.map((d) => (
                  <NativeSelectOption key={d.id} value={d.id}>
                    {d.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="pulse-prompt">{t('questionPromptLabel')}</Label>
              <Input
                id="pulse-prompt"
                className={PHONE_TARGET}
                maxLength={500}
                placeholder={t('questionPromptPlaceholder')}
                value={questionPrompt}
                onChange={(ev) => setQuestionPrompt(ev.target.value)}
              />
            </div>
          </div>

          <Button
            type="submit"
            size="sm"
            className={PHONE_TARGET}
            disabled={!canCreate}
            loading={createMut.isPending}
            data-testid="hr-pulse-create-submit"
          >
            {t('publishSurveyBtn')}
          </Button>
          {createMut.error && <ErrorText>{errorMessage(createMut.error)}</ErrorText>}
        </form>
      )}

      {surveysQ.isPending ? (
        <TableSkeleton columns={3} rows={2} />
      ) : surveysQ.error ? (
        <ErrorText>{errorMessage(surveysQ.error)}</ErrorText>
      ) : (surveysQ.data?.length ?? 0) === 0 ? (
        <Empty title={t('emptyAdminTitle')} hint={t('emptyAdminHint')} />
      ) : (
        <div className="space-y-3" data-testid="hr-pulse-survey-list">
          {surveysQ.data!.map((s) => {
            const agg = s.aggregate;
            const locked = agg.privacyLocked || agg.responseCount < HR_PULSE_MIN_RESPONSES;
            const themeOut = themeSummaries[s.id] ?? null;

            return (
              <div key={s.id} className="space-y-3 rounded-md border p-3" data-testid="hr-pulse-survey-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">{s.title}</span>
                      <Badge variant={s.status === 'open' ? 'success' : 'secondary'}>
                        {t(`surveyStatuses.${s.status}`)}
                      </Badge>
                      {s.quarter && <Badge variant="outline">{s.quarter}</Badge>}
                      <Badge variant="outline">
                        {s.departmentName ?? t('allCompanyScope')}
                      </Badge>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {t('closesOnMeta', { date: s.closesOn, count: String(agg.responseCount) })}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {!locked && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={themeMut.isPending && themeMut.variables === s.id}
                        onClick={() => themeMut.mutate(s.id)}
                        data-testid="hr-pulse-ly-themes"
                      >
                        {t('lyThemeBtn')}
                      </Button>
                    )}
                    {s.status !== 'closed' && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        aria-label={`${s.status === 'open' ? t('closeSurveyBtn') : t('openSurveyBtn')}: ${s.title}`}
                        disabled={statusMut.isPending}
                        onClick={() =>
                          statusMut.mutate({
                            surveyId: s.id,
                            status: s.status === 'open' ? 'closed' : 'open',
                          })
                        }
                        data-testid="hr-pulse-toggle-status"
                      >
                        {s.status === 'open' ? t('closeSurveyBtn') : t('openSurveyBtn')}
                      </Button>
                    )}
                  </div>
                </div>

                {locked ? (
                  <div
                    className="rounded-md border bg-muted/20 p-3 text-xs text-muted-foreground"
                    data-testid="hr-pulse-privacy-locked"
                  >
                    <Badge variant="warning" className="mr-2">
                      {s.status !== 'closed'
                        ? t('openLockBadge', { count: String(agg.responseCount), min: String(agg.minThreshold) })
                        : t('privacyLockBadge', { count: String(agg.responseCount), min: String(agg.minThreshold) })}
                    </Badge>
                    <span>
                      {s.status !== 'closed'
                        ? t('openLockBody', { min: String(agg.minThreshold) })
                        : t('privacyLockBody', { min: String(agg.minThreshold) })}
                    </span>
                  </div>
                ) : (
                  <div className="space-y-3" data-testid="hr-pulse-unlocked-results">
                    <div className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-4">
                      <div>
                        <div className="text-xs text-muted-foreground">{t('enpsScoreLabel')}</div>
                        <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground" data-testid="hr-pulse-enps-value">
                          {f.decimal(agg.enpsScore ?? '0', 2)}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground">{t('avgScoreLabel')}</div>
                        <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                          {`${f.decimal(agg.averageScore ?? '0', 2)}/10`}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground">{t('promotersLabel')}</div>
                        <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                          {agg.promotersCount ?? 0}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground">{t('passivesDetractorsLabel')}</div>
                        <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                          {`${agg.passivesCount ?? 0} / ${agg.detractorsCount ?? 0}`}
                        </div>
                      </div>
                    </div>

                    {themeOut && (
                      <div className="space-y-2 rounded-md border bg-muted/10 p-3" data-testid="hr-pulse-theme-box">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant={themeOut.status === 'used' ? 'proposal' : 'outline'}>
                            {t(`aiStates.${themeOut.status}`)}
                          </Badge>
                        </div>
                        <p className="text-sm text-foreground">{themeOut.summary}</p>
                        {themeOut.themes.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {themeOut.themes.map((theme, idx) => (
                              <Badge key={`${s.id}-theme-${idx}`} variant="secondary">
                                {theme}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {agg.anonymizedComments.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-muted-foreground">
                          {t('anonymousCommentsHeading', { count: String(agg.anonymizedComments.length) })}
                        </div>
                        <ul className="space-y-1 text-xs text-foreground">
                          {agg.anonymizedComments.map((comment, idx) => (
                            <li key={`${s.id}-c-${idx}`} className="rounded border bg-muted/10 px-2.5 py-1.5">
                              {comment}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {(statusMut.error || themeMut.error) && (
        <ErrorText>{errorMessage(statusMut.error ?? themeMut.error)}</ErrorText>
      )}
    </Card>
  );
}

export function HrSelfPulseCard() {
  const t = useTranslations('hrStage8d.pulse');
  const f = useFormat();

  const [selectedScores, setSelectedScores] = useState<Record<string, number | undefined>>({});
  const [comments, setComments] = useState<Record<string, string>>({});
  const [openedResultsId, setOpenedResultsId] = useState<string | null>(null);

  const listQ = useQuery({
    ...orpc.hr.self.pulse.list.queryOptions({ input: {} }),
    ...ONCE,
  });

  const resultsQ = useQuery({
    ...orpc.hr.self.pulse.results.queryOptions({ input: { surveyId: openedResultsId ?? '' } }),
    enabled: Boolean(openedResultsId),
    ...ONCE,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

  const submitMut = useMutation({
    mutationFn: (surveyId: string) => {
      const score = selectedScores[surveyId];
      if (score === undefined) throw new Error('Score required');
      const comment = comments[surveyId]?.trim() || null;
      return client.hr.self.pulse.submit({ surveyId, score, comment });
    },
    onSuccess: (_res, surveyId) => {
      setSelectedScores((cur) => ({ ...cur, [surveyId]: undefined }));
      setComments((cur) => ({ ...cur, [surveyId]: '' }));
      void refresh();
    },
  });

  return (
    <Card className="mb-6 space-y-4 p-4" data-testid="hr-self-pulse-card">
      <div>
        <h2 className="text-base font-medium text-foreground">{t('selfTitle')}</h2>
        <p className="mt-1 text-xs text-subtle-foreground">
          {t('selfPrivacyNotice', { min: String(HR_PULSE_MIN_RESPONSES) })}
        </p>
      </div>

      {listQ.isPending ? (
        <TableSkeleton columns={2} rows={2} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : (listQ.data?.length ?? 0) === 0 ? (
        <Empty title={t('emptySelfTitle')} hint={t('emptySelfHint')} />
      ) : (
        <div className="space-y-3">
          {listQ.data!.map((s) => {
            const chosen = selectedScores[s.id];
            const canSubmit = s.status === 'open' && !s.hasSubmitted && chosen !== undefined && !submitMut.isPending;
            const showingResults = openedResultsId === s.id;

            return (
              <div key={s.id} className="space-y-3 rounded-md border p-3" data-testid="hr-self-pulse-item">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">{s.title}</span>
                      {s.quarter && <Badge variant="outline">{s.quarter}</Badge>}
                      {s.hasSubmitted && (
                        <Badge variant="success" data-testid="hr-self-pulse-submitted-badge">
                          {t('submittedBadge')}
                        </Badge>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {s.questionPrompt ?? t('defaultEnpsPrompt')}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {s.privacyLocked ? (
                      <Badge variant="warning" data-testid="hr-self-pulse-locked-badge">
                        {t('privacyLockBadge', { count: String(s.responseCount), min: String(s.minThreshold) })}
                      </Badge>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        onClick={() => setOpenedResultsId(showingResults ? null : s.id)}
                        data-testid="hr-self-pulse-view-results"
                      >
                        {showingResults ? t('hideResultsBtn') : t('viewAggregateBtn')}
                      </Button>
                    )}
                  </div>
                </div>

                {s.status === 'open' && !s.hasSubmitted && (
                  <div className="space-y-3 pt-1">
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-foreground">{t('scoreScaleLabel')}</div>
                      <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('scoreScaleLabel')}>
                        {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((score) => (
                          <Button
                            key={score}
                            type="button"
                            size="sm"
                            variant={chosen === score ? 'default' : 'outline'}
                            className="min-h-11 min-w-11 tabular-nums"
                            aria-pressed={chosen === score}
                            aria-label={`${t('scoreButtonAria', { score: String(score) })}`}
                            onClick={() => setSelectedScores((cur) => ({ ...cur, [s.id]: score }))}
                            data-testid={`hr-self-pulse-score-${score}`}
                          >
                            {score}
                          </Button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`self-pulse-comment-${s.id}`}>{t('anonymousCommentLabel')}</Label>
                      <Textarea
                        id={`self-pulse-comment-${s.id}`}
                        className={PHONE_TARGET}
                        rows={2}
                        maxLength={1000}
                        placeholder={t('anonymousCommentPlaceholder')}
                        value={comments[s.id] ?? ''}
                        onChange={(ev) => setComments((cur) => ({ ...cur, [s.id]: ev.target.value }))}
                        data-testid="hr-self-pulse-comment"
                      />
                    </div>

                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      disabled={!canSubmit}
                      loading={submitMut.isPending && submitMut.variables === s.id}
                      onClick={() => submitMut.mutate(s.id)}
                      data-testid="hr-self-pulse-submit"
                    >
                      {t('submitAnonymousBtn')}
                    </Button>
                  </div>
                )}

                {showingResults && !s.privacyLocked && resultsQ.isError && (
                  <LoadError error={resultsQ.error} refetch={resultsQ.refetch} isFetching={resultsQ.isFetching} />
                )}

                {showingResults && !s.privacyLocked && resultsQ.data && resultsQ.data.surveyId === s.id && (
                  <div className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-3" data-testid="hr-self-pulse-results-box">
                    <div>
                      <div className="text-xs text-muted-foreground">{t('enpsScoreLabel')}</div>
                      <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                        {f.decimal(resultsQ.data.enpsScore ?? '0', 2)}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">{t('avgScoreLabel')}</div>
                      <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                        {`${f.decimal(resultsQ.data.averageScore ?? '0', 2)}/10`}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">{t('responsesTotalLabel')}</div>
                      <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                        {resultsQ.data.responseCount}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {submitMut.error && <ErrorText>{errorMessage(submitMut.error)}</ErrorText>}
    </Card>
  );
}
