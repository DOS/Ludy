// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 27 (S27-2, #8651): Atomic Offboarding Close & 1-Click 4-Sheet Offboarding Pack Card inside /hr/employees.
// Displays monthly departing employees, blockers, final settlement totals, 03/TNCN & D02-LT status,
// 1-click 4-sheet .xlsx download, and an explicit human-approved confirmation flow for settle_and_close.
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useDeferredValue, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrOffboardingPackSummary,
  type HrOffboardingSettleAndCloseResult,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { StepUpPrompt } from '../two-factor.tsx';
import { DataTable, ErrorText, Notice } from '../ui.tsx';
import { HrHubSkeleton } from './hr-skeletons.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, clientForOrg, errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import { saveBase64File } from '../../lib/save-file.ts';
import { toast } from '../../lib/toast.ts';

const MONTH_RE = /^(20\d{2})-(0[1-9]|1[0-2])$/;
const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-w-full max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_BTN_TARGET = 'min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal';
const NUM = 'text-right tabular-nums';

export interface HrOffboardingPackCardProps {
  orgSlug?: string | undefined;
  summaryOverride?: HrOffboardingPackSummary | undefined;
  errorOverride?: unknown;
  entitiesOverride?: ReadonlyArray<{ id: string; name: string }> | undefined;
  selectedEntityOverride?: string | undefined;
  onSettled?: ((res: HrOffboardingSettleAndCloseResult) => void) | undefined;
}

export function HrOffboardingPackCard({
  orgSlug = '',
  summaryOverride,
  errorOverride,
  entitiesOverride,
  selectedEntityOverride,
  onSettled,
}: HrOffboardingPackCardProps) {
  const t = useTranslations('hrEmployees.offboardingPack');
  const f = useFormat();
  const api = orgSlug ? clientForOrg(orgSlug) : client;

  const [month, setMonth] = useState(() => summaryOverride?.month ?? vietnamToday().slice(0, 7));
  const [legalEntityId, setLegalEntityId] = useState(selectedEntityOverride ?? '');
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    (summaryOverride?.employees ?? []).filter((e) => !e.erased && e.eligibleToSettle).map((e) => e.employeeId),
  );
  const [selectionTouched, setSelectionTouched] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [issueCertificates, setIssueCertificates] = useState(true);
  const [revokeWorkspaceAccess, setRevokeWorkspaceAccess] = useState(false);
  const [overrideNote, setOverrideNote] = useState('');
  const [localValidationError, setLocalValidationError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const monthValid = MONTH_RE.test(month);
  const deferredMonth = useDeferredValue(month);
  const deferredMonthValid = MONTH_RE.test(deferredMonth);
  const activeEntityId = selectedEntityOverride ?? legalEntityId;

  const entitiesQuery = useQuery({
    queryKey: ['legalEntities', 'list', orgSlug],
    queryFn: () => api.legalEntities.list(),
    enabled: summaryOverride === undefined && entitiesOverride === undefined,
    ...ONCE,
  });

  const summaryQuery = useQuery({
    queryKey: ['hr', 'payroll', 'offboardingPack', 'summary', orgSlug, deferredMonth, activeEntityId],
    queryFn: () =>
      api.hr.payroll.offboardingPack.summary({
        month: deferredMonth,
        ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
      }),
    enabled: summaryOverride === undefined && errorOverride === undefined && deferredMonthValid,
    retry: false,
  });

  const summary = summaryOverride ?? summaryQuery.data;

  useEffect(() => {
    if (selectionTouched || !summary) return;
    setSelectedIds(summary.employees.filter((e) => !e.erased && e.eligibleToSettle).map((e) => e.employeeId));
  }, [selectionTouched, summary]);

  const exportMut = useMutation({
    onMutate: () => {
      setActionNotice(null);
      setLocalValidationError(null);
    },
    mutationFn: async (vars: { orgSlug: string; month: string; legalEntityId: string }) => {
      const res = await api.hr.payroll.offboardingPack.export({
        month: vars.month,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
      });
      saveBase64File({
        filename: res.filename,
        mimeType: res.mimeType,
        contentBase64: res.xlsxBase64,
      });
      return res;
    },
    onSuccess: (res) => {
      const msg = t('downloadSuccess', { filename: res.filename });
      setActionNotice(msg);
      toast(msg);
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const settleMut = useMutation({
    onMutate: () => {
      setActionNotice(null);
      setLocalValidationError(null);
    },
    mutationFn: (vars: {
      orgSlug: string;
      month: string;
      legalEntityId: string;
      employeeIds: string[];
      issueCertificates: boolean;
      revokeWorkspaceAccess: boolean;
      overrideNote: string;
    }) =>
      api.hr.offboarding.settleAndClose({
        month: vars.month,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        employeeIds: vars.employeeIds,
        markEnded: true,
        issueCertificates: vars.issueCertificates,
        revokeWorkspaceAccess: vars.revokeWorkspaceAccess,
        ...(vars.overrideNote.trim() ? { overrideNote: vars.overrideNote.trim() } : {}),
      }),
    onSuccess: (res) => {
      setConfirmOpen(false);
      setOverrideNote('');
      const msg = t('settleSuccess', {
        settled: String(res.settledCount),
        certs: String(res.certificatesIssuedCount),
        d02: String(res.d02DecreaseCount),
      });
      setActionNotice(msg);
      const invalidation = Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.hr.key() }),
        queryClient.invalidateQueries({ queryKey: ['hr', 'payroll', 'offboardingPack', 'summary'] }),
      ]);
      toast(msg, 'success', { holdUntil: invalidation });
      onSettled?.(res);
    },
    onError: (err) => {
      if (!isStepUpRequired(err)) toast(errorMessage(err), 'error');
    },
  });

  const scopeKey = `${orgSlug}:${month}:${activeEntityId}`;
  const lastResetScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (lastResetScopeRef.current === scopeKey) return;
    lastResetScopeRef.current = scopeKey;
    setSelectionTouched(false);
    setConfirmOpen(false);
    setOverrideNote('');
    setLocalValidationError(null);
    setActionNotice(null);
    exportMut.reset();
    settleMut.reset();
  }, [scopeKey, exportMut, settleMut]);

  const entities = entitiesOverride ?? entitiesQuery.data ?? [];
  const exportErrorForScope =
    exportMut.variables &&
    `${exportMut.variables.orgSlug}:${exportMut.variables.month}:${exportMut.variables.legalEntityId}` === scopeKey
      ? exportMut.error
      : null;
  const settleErrorForScope =
    settleMut.variables &&
    `${settleMut.variables.orgSlug}:${settleMut.variables.month}:${settleMut.variables.legalEntityId}` === scopeKey
      ? settleMut.error
      : null;
  const activeError = errorOverride ?? settleErrorForScope ?? exportErrorForScope ?? summaryQuery.error;

  const selectableIds = (summary?.employees ?? []).filter((e) => !e.erased).map((e) => e.employeeId);
  const validSelectedIds = selectedIds.filter((id) => selectableIds.includes(id));

  const canDownload = monthValid && (summary ? summary.ready : !summaryQuery.isLoading && !activeError);
  const canOpenConfirm = monthValid && selectableIds.length > 0 && validSelectedIds.length > 0 && !settleMut.isPending;

  const toggleEmployee = (empId: string, checked: boolean) => {
    setSelectionTouched(true);
    setLocalValidationError(null);
    setSelectedIds((prev) => {
      if (checked) return prev.includes(empId) ? prev : [...prev, empId];
      return prev.filter((id) => id !== empId);
    });
  };

  const handleConfirmSettle = () => {
    if (validSelectedIds.length === 0) {
      setLocalValidationError(t('noSelectionError'));
      return;
    }
    settleMut.mutate({
      orgSlug,
      month,
      legalEntityId: activeEntityId,
      employeeIds: validSelectedIds,
      issueCertificates,
      revokeWorkspaceAccess,
      overrideNote,
    });
  };

  return (
    <Card
      className="block min-w-0 p-4 print:hidden"
      data-testid="hr-offboarding-pack-card"
      aria-label={t('title')}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {summary && (
          <Badge variant="outline" className="tabular-nums">
            {summary.month}
          </Badge>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="hr-offboarding-pack-month">{t('monthLabel')}</Label>
          <Input
            id="hr-offboarding-pack-month"
            type="month"
            className={PHONE_INPUT_TARGET}
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            data-testid="hr-offboarding-pack-month"
          />
        </div>
        {entities.length > 1 && (
          <div className="min-w-0 max-w-full space-y-1">
            <Label htmlFor="hr-offboarding-pack-entity">{t('legalEntityLabel')}</Label>
            <NativeSelect
              id="hr-offboarding-pack-entity"
              className={PHONE_SELECT_TARGET}
              value={activeEntityId}
              onChange={(e) => {
                const nextEntity = e.target.value;
                startTransition(() => setLegalEntityId(nextEntity));
              }}
              data-testid="hr-offboarding-pack-entity"
            >
              <NativeSelectOption value="">{t('defaultEntity')}</NativeSelectOption>
              {entities.map((ent) => (
                <NativeSelectOption key={ent.id} value={ent.id}>
                  {ent.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <Button
          type="button"
          className={PHONE_BTN_TARGET}
          loading={exportMut.isPending}
          disabled={!canDownload}
          onClick={() => exportMut.mutate({ orgSlug, month, legalEntityId: activeEntityId })}
          data-testid="hr-offboarding-pack-download-btn"
        >
          {t('downloadBtn')}
        </Button>
        <Button
          type="button"
          variant="outline"
          className={PHONE_BTN_TARGET}
          disabled={!canOpenConfirm}
          onClick={() => {
            setLocalValidationError(null);
            setConfirmOpen((prev) => !prev);
          }}
          data-testid="hr-offboarding-pack-settle-open-btn"
        >
          {t('settleOpenBtn')}
        </Button>
      </div>

      {confirmOpen && (
        <div
          className="mt-4 space-y-3 rounded-md bg-muted/30 p-4"
          data-testid="hr-offboarding-pack-confirm-box"
        >
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">
              {t('settleConfirmTitle', { count: String(validSelectedIds.length) })}
            </p>
            <p className="text-xs text-muted-foreground">{t('settleConfirmHint')}</p>
          </div>

          <div className="flex flex-col gap-2">
            <label
              htmlFor="hr-offboarding-pack-issue-cert"
              className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground"
            >
              <Checkbox
                id="hr-offboarding-pack-issue-cert"
                checked={issueCertificates}
                onCheckedChange={(checked) => setIssueCertificates(checked === true)}
                data-testid="hr-offboarding-pack-issue-cert"
              />
              <span>{t('issueCertLabel')}</span>
            </label>
            <label
              htmlFor="hr-offboarding-pack-revoke-access"
              className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground"
            >
              <Checkbox
                id="hr-offboarding-pack-revoke-access"
                checked={revokeWorkspaceAccess}
                onCheckedChange={(checked) => setRevokeWorkspaceAccess(checked === true)}
                data-testid="hr-offboarding-pack-revoke-access"
              />
              <span>{t('revokeAccessLabel')}</span>
            </label>
          </div>

          <div className="space-y-1">
            <Label htmlFor="hr-offboarding-pack-override-note">{t('overrideNoteLabel')}</Label>
            <Textarea
              id="hr-offboarding-pack-override-note"
              rows={2}
              value={overrideNote}
              onChange={(e) => setOverrideNote(e.target.value)}
              placeholder={t('overrideNotePlaceholder')}
              data-testid="hr-offboarding-pack-override-note"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              className={PHONE_BTN_TARGET}
              loading={settleMut.isPending}
              onClick={handleConfirmSettle}
              data-testid="hr-offboarding-pack-settle-confirm-btn"
            >
              {t('settleConfirmBtn')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={PHONE_BTN_TARGET}
              disabled={settleMut.isPending}
              onClick={() => setConfirmOpen(false)}
              data-testid="hr-offboarding-pack-settle-cancel-btn"
            >
              {t('settleCancelBtn')}
            </Button>
          </div>
        </div>
      )}

      {summaryQuery.isLoading && !summary && (
        <div className="mt-4">
          <HrHubSkeleton
            columns={7}
            rows={2}
            hasToolbar={false}
            testId="hr-offboarding-pack-skeleton"
          />
        </div>
      )}

      {summary && (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={summary.totalDepartingCount > 0 ? 'secondary' : 'outline'}
              className="tabular-nums"
              data-testid="hr-offboarding-pack-departing-badge"
            >
              {t('departingBadge', { count: String(summary.totalDepartingCount) })}
            </Badge>
            <Badge
              variant={summary.settledCount > 0 ? 'success' : 'secondary'}
              className="tabular-nums"
              data-testid="hr-offboarding-pack-settled-badge"
            >
              {t('settledBadge', { count: String(summary.settledCount) })}
            </Badge>
            <Badge
              variant={summary.blockedCount > 0 ? 'warning' : 'success'}
              className="tabular-nums"
              data-testid="hr-offboarding-pack-blocked-badge"
            >
              {t('blockedBadge', { count: String(summary.blockedCount) })}
            </Badge>
            <Badge
              variant={summary.d02DecreaseCount > 0 ? 'brand' : 'secondary'}
              className="tabular-nums"
              data-testid="hr-offboarding-pack-d02-badge"
            >
              {t('d02Badge', { count: String(summary.d02DecreaseCount) })}
            </Badge>
            <Badge
              variant={summary.certificate03IssuedCount > 0 ? 'success' : 'secondary'}
              className="tabular-nums"
              data-testid="hr-offboarding-pack-cert03-badge"
            >
              {t('cert03Badge', { count: String(summary.certificate03IssuedCount) })}
            </Badge>
          </div>

          <dl className="grid grid-cols-1 gap-3 rounded-md bg-muted/30 p-3 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">{t('netPayLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">
                {f.money(summary.totalFinalPayNet, 'VND')}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('leavePayoutLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">
                {f.money(summary.totalUnusedLeavePayout, 'VND')}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('advanceClawbackLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">
                {f.money(summary.totalAdvanceClawback, 'VND')}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('severanceLabel')}</dt>
              <dd className="font-medium tabular-nums text-foreground">
                {f.money(summary.totalSeverance, 'VND')}
              </dd>
            </div>
          </dl>

          {!summary.ready && (
            <p className="text-sm text-muted-foreground">{t('notReadyHint', { month: summary.month })}</p>
          )}

          {summary.employees.length > 0 && (
            <DataTable
              head={[
                t('selectCol'),
                t('colEmployee'),
                t('colEndedOn'),
                t('colStatus'),
                t('colSettlement'),
                t('colAdvance'),
                t('colBlockers'),
                t('colTaxAndD02'),
              ]}
              numeric={[4, 5, 6]}
            >
              {summary.employees.map((emp) => {
                const checked = validSelectedIds.includes(emp.employeeId);
                const statusBadge = emp.erased ? (
                  <Badge variant="secondary">{t('statusErased')}</Badge>
                ) : emp.blocked ? (
                  <Badge variant="warning">{t('statusBlocked', { count: String(emp.blockingItemsCount) })}</Badge>
                ) : emp.employeeStatus === 'ended' ? (
                  <Badge variant="success">{t('statusSettled')}</Badge>
                ) : (
                  <Badge variant="outline">{t('statusReady')}</Badge>
                );
                const certLabel =
                  emp.pitAuthorizationStatus === 'authorized'
                    ? t('certAuthTag')
                    : emp.certificate03Issued
                      ? t('certIssuedTag')
                      : t('certPendingTag');
                return (
                  <TableRow key={emp.employeeId}>
                    <TableCell>
                      <Checkbox
                        id={`hr-offboarding-pack-emp-${emp.employeeId}`}
                        checked={checked}
                        disabled={emp.erased}
                        aria-label={t('selectEmployeeAria', { name: emp.displayName })}
                        onCheckedChange={(val) => toggleEmployee(emp.employeeId, val === true)}
                      />
                    </TableCell>
                    <TableCell className="min-w-36 font-medium text-foreground">
                      <div>{emp.displayName}</div>
                      {emp.departmentName && (
                        <div className="text-xs text-muted-foreground">{emp.departmentName}</div>
                      )}
                    </TableCell>
                    <TableCell className="tabular-nums text-xs text-muted-foreground">
                      {emp.endedOn ? f.date(emp.endedOn) : '-'}
                    </TableCell>
                    <TableCell>{statusBadge}</TableCell>
                    <TableCell className={NUM}>{f.money(emp.totalSettlementAmount, 'VND')}</TableCell>
                    <TableCell className={NUM}>{f.money(emp.openSalaryAdvanceAmount, 'VND')}</TableCell>
                    <TableCell className={NUM}>{String(emp.blockingItemsCount)}</TableCell>
                    <TableCell className="text-xs">
                      <div className="flex flex-wrap gap-1">
                        <Badge variant={emp.certificate03Issued ? 'success' : 'secondary'}>{certLabel}</Badge>
                        {emp.d02DecreaseIncluded && <Badge variant="brand">{t('d02Tag')}</Badge>}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </DataTable>
          )}

          {summary.warnings.length > 0 && (
            <div className="space-y-1 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">{t('warningsTitle')}</p>
              <ul className="list-disc space-y-0.5 pl-4">
                {summary.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <Alert className="mt-4" data-testid="hr-offboarding-pack-notice">
        <p className="text-xs text-muted-foreground">{t('notSent')}</p>
      </Alert>

      {actionNotice && (
        <div className="mt-3" data-testid="hr-offboarding-pack-action-notice">
          <Notice>{actionNotice}</Notice>
        </div>
      )}

      {localValidationError && (
        <div className="mt-3" data-testid="hr-offboarding-pack-error">
          <ErrorText>{localValidationError}</ErrorText>
        </div>
      )}

      {Boolean(activeError) && isStepUpRequired(activeError) && (
        <div className="mt-3">
          <StepUpPrompt action={t('settleConfirmBtn')} onVerified={() => settleMut.reset()} />
        </div>
      )}

      {Boolean(activeError) && !isStepUpRequired(activeError) && (
        <div className="mt-3" data-testid="hr-offboarding-pack-error">
          <ErrorText>{errorMessage(activeError)}</ErrorText>
        </div>
      )}
    </Card>
  );
}
