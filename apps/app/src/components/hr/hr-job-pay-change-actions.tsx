// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 S43-3 (#12520, docs/plan/payroll.md section 45): the decisions on one job or pay change (approve with a fresh
// second factor, reject with a reason, cancel, apply when due), the contract addendum handoff of a change, and the queue
// of changes shown in /hr/employees (Approvals tab, and the Directory's scheduled-changes filter).
import { useId, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrEmployee,
  type HrEmployeeSummary,
  type HrJobPayChangeStatus,
  type HrJobPayChangeView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import { useHrMoney } from '../../lib/hr-currency.ts';
import { toast } from '../../lib/toast.ts';
import { HrContractSignHandoff, type HrContractSignSource } from '../hr-contract-sign-handoff.tsx';
import { StepUpPrompt } from '../two-factor.tsx';
import { ErrorText, LoadError, TableSkeleton } from '../ui.tsx';

// Pay reads leave an audit row each: read once, again only after a change, and keep nothing once the panel closes.
export const JOB_PAY_ONCE = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  gcTime: 0,
} as const;
const TARGET = 'min-h-11';
const QUEUE_LIMIT = 200;

export const JOB_PAY_STATUS_BADGE: Record<HrJobPayChangeStatus, 'warning' | 'secondary' | 'success' | 'outline' | 'destructive'> = {
  pending_approval: 'warning',
  scheduled: 'secondary',
  applied: 'success',
  cancelled: 'outline',
  rejected: 'destructive',
};

export async function refreshJobPayChanges(): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.hr.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.today.list.key() }),
  ]);
}

export type JobPayChangeRef = Pick<HrJobPayChangeView, 'id' | 'status' | 'effectiveOn'>;

/** The decisions a person may take on a change in its present state. The server checks every one again. */
export function HrJobPayChangeActions({
  change,
  onChanged,
}: {
  change: JobPayChangeRef;
  onChanged?: ((next: HrJobPayChangeView | null) => void) | undefined;
}) {
  const t = useTranslations('hrEmployees.jobPayChange');
  const id = useId();
  const [asking, setAsking] = useState<'reject' | 'cancel' | null>(null);
  const [reason, setReason] = useState('');
  // A second press before the first render of the pending state must not send the decision twice.
  const busyRef = useRef(false);

  const decide = useMutation({
    mutationFn: async (action: 'approve' | 'reject' | 'cancel' | 'apply'): Promise<HrJobPayChangeView | null> => {
      const changeId = change.id;
      if (action === 'approve') return client.hr.jobPayChange.approve({ changeId });
      if (action === 'reject') return client.hr.jobPayChange.reject({ changeId, decisionNote: reason.trim() });
      if (action === 'cancel') {
        const decisionNote = reason.trim();
        return client.hr.jobPayChange.cancel({ changeId, ...(decisionNote ? { decisionNote } : {}) });
      }
      const result = await client.hr.jobPayChange.applyDue({ changeId });
      if (result.appliedCount !== 1) throw new Error(t('applyNothing'));
      return null;
    },
    onSuccess: async (next, action) => {
      setAsking(null);
      setReason('');
      const invalidation = refreshJobPayChanges();
      const done = action === 'approve' && next?.status === 'scheduled' ? 'scheduled' : action;
      toast(t(`done.${done}`), 'success', { holdUntil: invalidation });
      onChanged?.(next);
      await invalidation;
    },
    onError: (error) => {
      if (isStepUpRequired(error)) return;
      // Someone else may have settled it: read the real state again. The row can go with it, so the reason is a toast too.
      toast(errorMessage(error), 'error');
      void refreshJobPayChanges();
    },
    onSettled: () => {
      busyRef.current = false;
    },
  });
  const run = (action: 'approve' | 'reject' | 'cancel' | 'apply') => {
    if (busyRef.current) return;
    busyRef.current = true;
    decide.mutate(action);
  };

  const pending = change.status === 'pending_approval';
  const scheduled = change.status === 'scheduled';
  if (!pending && !scheduled) return null;
  const due = scheduled && change.effectiveOn <= vietnamToday();
  const stepUp = decide.variables === 'approve' && decide.error !== null && isStepUpRequired(decide.error);
  const loading = (action: string) => decide.isPending && decide.variables === action;

  if (stepUp) {
    return (
      <div data-testid="hr-job-pay-change-step-up">
        <StepUpPrompt action={t('approve')} onVerified={() => run('approve')} onCancel={() => decide.reset()} />
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {asking === null ? (
        <div className="flex flex-wrap gap-2">
          {pending && (
            <Button
              type="button"
              size="sm"
              className={TARGET}
              disabled={decide.isPending}
              loading={loading('approve')}
              onClick={() => run('approve')}
              data-testid="hr-job-pay-change-approve"
            >
              {t('approve')}
            </Button>
          )}
          {due && (
            <Button
              type="button"
              size="sm"
              className={TARGET}
              disabled={decide.isPending}
              loading={loading('apply')}
              onClick={() => run('apply')}
              data-testid="hr-job-pay-change-apply"
            >
              {t('apply')}
            </Button>
          )}
          {pending && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TARGET}
              disabled={decide.isPending}
              onClick={() => {
                decide.reset();
                setAsking('reject');
              }}
              data-testid="hr-job-pay-change-reject"
            >
              {t('reject')}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={TARGET}
            disabled={decide.isPending}
            onClick={() => {
              decide.reset();
              setAsking('cancel');
            }}
            data-testid="hr-job-pay-change-cancel"
          >
            {t('cancelChange')}
          </Button>
        </div>
      ) : (
        <div className="space-y-2 rounded-md border p-3" data-testid="hr-job-pay-change-confirm">
          <Label htmlFor={`${id}-reason`}>{asking === 'reject' ? t('rejectReason') : t('cancelReason')}</Label>
          <Input
            id={`${id}-reason`}
            autoFocus
            className={TARGET}
            value={reason}
            maxLength={1000}
            onChange={(ev) => setReason(ev.target.value)}
            data-testid="hr-job-pay-change-reason"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              className={TARGET}
              loading={decide.isPending}
              disabled={decide.isPending || (asking === 'reject' && reason.trim() === '')}
              onClick={() => run(asking)}
              data-testid="hr-job-pay-change-confirm-btn"
            >
              {asking === 'reject' ? t('confirmReject') : t('confirmCancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={TARGET}
              disabled={decide.isPending}
              onClick={() => {
                decide.reset();
                setAsking(null);
                setReason('');
              }}
            >
              {t('back')}
            </Button>
          </div>
        </div>
      )}
      {decide.error && <ErrorText>{errorMessage(decide.error)}</ErrorText>}
    </div>
  );
}

/** The addendum of a change: issue its draft, then hand it to eSign. Waits until the change itself is approved. */
export function HrJobPayChangeAddendumHandoff({
  employee,
  employer,
  addendumId,
  status,
  signEnabled,
}: {
  employee: HrEmployee;
  employer: HrContractSignSource['employer'];
  addendumId: string;
  status: HrJobPayChangeStatus;
  signEnabled: boolean;
}) {
  const t = useTranslations('hrEmployees.jobPayChange');
  const live = signEnabled && !employee.erased && status !== 'cancelled' && status !== 'rejected';
  const approved = status === 'scheduled' || status === 'applied';
  const list = useQuery({
    ...orpc.hr.addendum.list.queryOptions({ input: { employeeId: employee.id } }),
    ...JOB_PAY_ONCE,
    enabled: live && approved,
  });
  const issue = useMutation({
    mutationFn: () => client.hr.addendum.issue({ addendumId }),
    onSuccess: () => refreshJobPayChanges(),
  });
  const link = useMutation({
    mutationFn: (signEnvelopeId: string) => client.hr.addendum.esign.link({ addendumId, signEnvelopeId }),
    onSuccess: () => refreshJobPayChanges(),
  });

  if (!live) return null;
  if (!approved) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="hr-job-pay-change-addendum-waiting">
        {t('addendumWaiting')}
      </p>
    );
  }
  if (list.error) return <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />;
  const addendum = list.data?.find((item) => item.id === addendumId);
  const employment = employee.employments.find((row) => row.id === addendum?.employmentId) ?? employee.current;
  if (!addendum || !employment || addendum.status === 'voided') return null;
  const error = issue.error ?? link.error;
  return (
    <div className="space-y-2" data-testid="hr-job-pay-change-addendum">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{t('addendumNumber', { number: addendum.addendumNumber })}</span>
        {addendum.status === 'draft' ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={TARGET}
            loading={issue.isPending}
            disabled={issue.isPending}
            onClick={() => issue.mutate()}
            data-testid="hr-job-pay-change-addendum-issue"
          >
            {t('addendumIssue')}
          </Button>
        ) : (
          <HrContractSignHandoff
            source={{
              employment,
              employee: {
                id: employee.id,
                displayName: employee.displayName,
                legalEntityId: employee.legalEntityId,
                departmentName: employee.departmentName,
                jobTitle: employee.jobTitle,
                address: employee.address,
                birthDate: employee.birthDate,
              },
              ...(employer !== undefined ? { employer } : {}),
              addendum: {
                id: addendum.id,
                addendumNumber: addendum.addendumNumber,
                effectiveOn: addendum.effectiveOn,
                status: addendum.status,
              },
            }}
            canEdit={
              employee.status === 'active' && addendum.syncedEmploymentId === null && addendum.esignStatus !== 'completed'
            }
            signEnabled={signEnabled}
            onCreated={(envelopeId) => link.mutate(envelopeId)}
          />
        )}
      </div>
      {error && <ErrorText>{errorMessage(error)}</ErrorText>}
    </div>
  );
}

/** The amounts a change moves, in the change's own currency; null when it moves no pay. */
export function useJobPayChangePaySummary() {
  const t = useTranslations('hrEmployees.jobPayChange');
  const te = useTranslations('hrEmployees');
  const money = useHrMoney();
  return (change: HrJobPayChangeView): string | null => {
    const rate = (basis: HrJobPayChangeView['newPayBasis'], base: string | null, hourly: string | null, piece: string | null) =>
      basis === 'hourly' ? hourly : basis === 'piece_rate' ? piece : base;
    const nextBasis = change.newPayBasis ?? change.previousPayBasis;
    const next = rate(nextBasis, change.newBaseWage, change.newHourlyRate, change.newPieceRate);
    const before = rate(change.previousPayBasis, change.previousBaseWage, change.previousHourlyRate, change.previousPieceRate);
    const show = (value: string | null, basis: HrJobPayChangeView['newPayBasis']) =>
      value === null ? '-' : t(`rate.${basis ?? 'monthly'}`, { amount: money.format(value, change.currency) });
    if (next === null) {
      if (change.newPayBasis === null || change.newPayBasis === change.previousPayBasis) return null;
      const beforeText =
        before !== null
          ? show(before, change.previousPayBasis)
          : change.previousPayBasis !== null
            ? te(`payBases.${change.previousPayBasis}`)
            : '-';
      return t('fromTo', { before: beforeText, after: te(`payBases.${change.newPayBasis}`) });
    }
    return t('fromTo', { before: show(before, change.previousPayBasis), after: show(next, nextBasis) });
  };
}

/** Everything a change moves, before and after, so nobody approves a field they were not shown. */
export function HrJobPayChangeDetails({ change, showPay = true }: { change: HrJobPayChangeView; showPay?: boolean }) {
  const t = useTranslations('hrEmployees.jobPayChange');
  const paySummary = useJobPayChangePaySummary();
  const departments = useQuery({
    ...orpc.hr.departments.list.queryOptions({ input: { includeArchived: true } }),
    ...JOB_PAY_ONCE,
    enabled: change.newDepartmentId !== null,
  });
  const locations = useQuery({
    ...orpc.hr.workLocations.list.queryOptions({ input: { legalEntityId: change.legalEntityId, includeArchived: true } }),
    ...JOB_PAY_ONCE,
    enabled: change.newHomeLocationId !== null,
  });
  const people = useQuery({
    ...orpc.hr.payroll.employees.list.queryOptions({ input: { status: 'all', limit: 200 } }),
    ...JOB_PAY_ONCE,
    enabled: change.newManagerEmployeeId !== null,
  });
  // An id with no name to show is still said to change: the row never goes missing.
  const named = (id: string | null, name: string | undefined) => (id === null ? '-' : (name ?? t('unknownName')));
  const department = (id: string | null) => named(id, departments.data?.find((row) => row.id === id)?.name);
  const location = (id: string | null) => named(id, locations.data?.locations?.find((row) => row.id === id)?.name);
  const person = (id: string | null) => named(id, people.data?.find((row) => row.id === id)?.displayName);

  const lines: { key: string; label: string; text: string }[] = [];
  const add = (key: string, label: string, before: string, after: string) =>
    lines.push({ key, label, text: t('fromTo', { before, after }) });
  if (change.newJobTitle !== null) add('title', t('newJobTitle'), change.previousJobTitle ?? '-', change.newJobTitle);
  if (change.newDepartmentId !== null) {
    add('department', t('newDepartment'), department(change.previousDepartmentId), department(change.newDepartmentId));
  }
  if (change.newHomeLocationId !== null) {
    add('location', t('newLocation'), location(change.previousHomeLocationId), location(change.newHomeLocationId));
  }
  if (change.newManagerEmployeeId !== null) {
    add('manager', t('newManager'), person(change.previousManagerEmployeeId), person(change.newManagerEmployeeId));
  }
  const pay = showPay ? paySummary(change) : null;
  if (pay !== null) lines.push({ key: 'pay', label: t('newPay'), text: pay });
  if (showPay && Array.isArray(change.allowanceChanges)) {
    for (const [idx, raw] of change.allowanceChanges.entries()) {
      const code = typeof raw.code === 'string' ? raw.code : 'other';
      if (raw.op === 'deactivate') {
        const to = typeof raw.effectiveTo === 'string' ? raw.effectiveTo : change.effectiveOn;
        lines.push({
          key: `allowance-${idx}`,
          label: code,
          text: t('allowanceDeactivate', { date: to }),
        });
      } else {
        const label = typeof raw.label === 'string' ? raw.label : code;
        const amount = typeof raw.amount === 'string' ? raw.amount : '-';
        const exempt = typeof raw.taxExemptAmount === 'string' ? raw.taxExemptAmount : null;
        const calcBasis = raw.calcBasis === 'per_worked_day' ? 'per_worked_day' : 'flat_monthly';
        const capDays = typeof raw.prorateCapDays === 'string' ? raw.prorateCapDays : null;
        const unitText =
          calcBasis === 'per_worked_day'
            ? capDays
              ? t('allowancePerWorkedDayCap', { days: capDays })
              : t('allowancePerWorkedDay')
            : t('allowancePerMonth');
        const from = typeof raw.effectiveFrom === 'string' ? raw.effectiveFrom : change.effectiveOn;
        const to = typeof raw.effectiveTo === 'string' ? ` - ${raw.effectiveTo}` : '';
        const exemptText = exempt ? t('allowanceTaxExempt', { amount: exempt }) : '';
        lines.push({
          key: `allowance-${idx}`,
          label,
          text: `${amount} ${change.currency}${unitText}${exemptText} · ${from}${to}`,
        });
      }
    }
  }
  return (
    <dl className="space-y-1 text-xs" data-testid="hr-job-pay-change-details">
      {lines.map((line) => (
        <div key={line.key} className="flex flex-wrap gap-x-2" data-testid={`hr-job-pay-change-detail-${line.key}`}>
          <dt className="text-muted-foreground">{line.label}</dt>
          <dd className="tabular-nums">{line.text}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Changes waiting for approval, or approved ones waiting for their date (soonest first). */
export function HrJobPayChangeQueue({
  status,
  employees,
  onOpenEmployee,
}: {
  status: 'pending_approval' | 'scheduled';
  employees: readonly Pick<HrEmployeeSummary, 'id' | 'displayName'>[];
  onOpenEmployee: (employeeId: string) => void;
}) {
  const t = useTranslations('hrEmployees.jobPayChange');
  const f = useFormat();
  const q = useQuery({
    ...orpc.hr.jobPayChange.list.queryOptions({ input: { status, limit: QUEUE_LIMIT } }),
    ...JOB_PAY_ONCE,
  });
  const names = new Map(employees.map((row) => [row.id, row.displayName]));
  const items = [...(q.data?.items ?? [])].sort((a, b) => a.effectiveOn.localeCompare(b.effectiveOn));
  const today = vietnamToday();
  const key = status === 'pending_approval' ? 'pending' : 'scheduled';
  const headingId = `hr-job-pay-changes-${key}-title`;
  return (
    <Card
      id={`hr-job-pay-changes-${key}`}
      tabIndex={-1}
      role="region"
      aria-labelledby={headingId}
      className="block space-y-3 p-4 outline-none"
      data-testid={`hr-job-pay-changes-${key}`}
    >
      <div>
        <h2 id={headingId} className="text-base font-medium text-foreground">
          {t(`queue.${key}.title`)}
        </h2>
        <p className="text-xs text-muted-foreground">{t(`queue.${key}.hint`)}</p>
      </div>
      {q.isPending ? (
        <TableSkeleton columns={3} rows={2} />
      ) : q.error ? (
        <LoadError error={q.error} refetch={q.refetch} isFetching={q.isFetching} />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid={`hr-job-pay-changes-${key}-empty`}>
          {t(`queue.${key}.empty`)}
        </p>
      ) : (
        <ul className="space-y-2">
          {items.map((change) => (
              <li key={change.id} className="space-y-2 rounded-md border p-3 text-sm" data-testid="hr-job-pay-change-row">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className={TARGET}
                    onClick={() => onOpenEmployee(change.employeeId)}
                    data-testid="hr-job-pay-change-employee"
                  >
                    {names.get(change.employeeId) ?? t('openEmployee')}
                  </Button>
                  <Badge variant="secondary">{t(`kinds.${change.changeKind}`)}</Badge>
                  {status === 'scheduled' && change.effectiveOn <= today && <Badge variant="warning">{t('due')}</Badge>}
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('effectiveOnDate', { date: f.date(change.effectiveOn) })}
                  </span>
                </div>
                <HrJobPayChangeDetails change={change} />
                {change.note !== null && <p className="text-xs text-muted-foreground">{change.note}</p>}
                <HrJobPayChangeActions change={change} />
              </li>
          ))}
        </ul>
      )}
      {items.length >= QUEUE_LIMIT && <p className="text-xs text-muted-foreground">{t('queue.capped', { count: f.number(QUEUE_LIMIT) })}</p>}
    </Card>
  );
}
