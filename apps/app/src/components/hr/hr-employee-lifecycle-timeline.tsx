// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 S43-3 (#12520, docs/plan/payroll.md section 45): one employee's history in one list (terms, job and pay changes,
// addendums, probation, recognition, offboarding) with category filters and the changes still ahead on top. When the server
// answers `salaryVisible: false` no amount is drawn, whatever the event carries.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  HR_CONTRACT_TYPES,
  HR_JOB_PAY_CHANGE_KINDS,
  HR_JOB_PAY_CHANGE_STATUSES,
  type HrEmployee,
  type HrJobPayChangeStatus,
  type HrTimelineEvent,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { useFormat } from '../../i18n/provider.tsx';
import { orpc } from '../../lib/api.ts';
import { useHrMoney } from '../../lib/hr-currency.ts';
import type { HrContractSignSource } from '../hr-contract-sign-handoff.tsx';
import { LoadError, TableSkeleton } from '../ui.tsx';
import {
  HrJobPayChangeActions,
  HrJobPayChangeAddendumHandoff,
  HrJobPayChangeDetails,
  JOB_PAY_ONCE,
  JOB_PAY_STATUS_BADGE,
} from './hr-job-pay-change-actions.tsx';

export const LIFECYCLE_FILTERS = ['all', 'job_pay', 'contracts', 'probation', 'recognition'] as const;
export type LifecycleFilter = (typeof LIFECYCLE_FILTERS)[number];

const PROBATION_DECISIONS = ['pass', 'extend', 'terminate'] as const;

const oneOf = <T extends string>(values: readonly T[], value: string | null | undefined): T | null =>
  values.find((item) => item === value) ?? null;

/** The filters an event shows under, besides "all". A change with an addendum is both a pay and a contract event. */
export function lifecycleCategories(event: Pick<HrTimelineEvent, 'kind' | 'metadata'>): readonly LifecycleFilter[] {
  switch (event.kind) {
    case 'employment_started':
      return ['job_pay', 'contracts'];
    case 'job_pay_change':
      return event.metadata.contractAddendumId ? ['job_pay', 'contracts'] : ['job_pay'];
    case 'addendum_issued':
      return ['contracts'];
    case 'probation_reviewed':
    case 'offboarding':
      return ['probation'];
    case 'recognition_discipline':
      return ['recognition'];
  }
}

const changeStatus = (event: HrTimelineEvent): HrJobPayChangeStatus | null =>
  event.kind === 'job_pay_change' ? oneOf(HR_JOB_PAY_CHANGE_STATUSES, event.status) : null;

export function HrEmployeeLifecycleTimelinePanel({
  employee,
  employer,
  signEnabled,
}: {
  employee: HrEmployee;
  employer: HrContractSignSource['employer'];
  signEnabled: boolean;
}) {
  const t = useTranslations('hrEmployees.timeline');
  const tc = useTranslations('hrEmployees.jobPayChange');
  const te = useTranslations('hrEmployees');
  const f = useFormat();
  const [filter, setFilter] = useState<LifecycleFilter>('all');
  const q = useQuery({
    ...orpc.hr.timeline.get.queryOptions({ input: { employeeId: employee.id } }),
    ...JOB_PAY_ONCE,
  });
  const money = useHrMoney(q.data?.currency);
  const salaryVisible = q.data?.salaryVisible === true;
  const events: readonly HrTimelineEvent[] = q.data?.events ?? [];
  const upcoming = events.filter((ev) => {
    const status = changeStatus(ev);
    return status === 'pending_approval' || status === 'scheduled';
  });
  // The timeline carries title and pay only: the full request is read before anyone is offered a decision on it.
  const requests = useQuery({
    ...orpc.hr.jobPayChange.list.queryOptions({ input: { employeeId: employee.id, limit: 200 } }),
    ...JOB_PAY_ONCE,
    enabled: events.some((ev) => ev.kind === 'job_pay_change'),
  });
  const upcomingIds = new Set(upcoming.map((ev) => ev.id));
  // Newest first: the latest change is what a person opens the history for.
  const shown = events
    .filter((ev) => !upcomingIds.has(ev.id) && (filter === 'all' || lifecycleCategories(ev).includes(filter)))
    .reverse();

  const titleOf = (ev: HrTimelineEvent): string => {
    const { metadata } = ev;
    if (ev.kind === 'job_pay_change') {
      const kind = oneOf(HR_JOB_PAY_CHANGE_KINDS, metadata.changeKind);
      return kind ? tc(`kinds.${kind}`) : t('kinds.job_pay_change');
    }
    if (ev.kind === 'employment_started') {
      const type = oneOf(HR_CONTRACT_TYPES, metadata.contractType);
      return type ? te(`contracts.${type}`) : t('kinds.employment_started');
    }
    if (ev.kind === 'probation_reviewed') {
      const decision = oneOf(PROBATION_DECISIONS, metadata.decision);
      return decision ? te(`probation.decisions.${decision}`) : t('kinds.probation_reviewed');
    }
    if (ev.kind === 'offboarding' && ev.id.startsWith('offboarding:employee:')) return t('employmentEnded');
    return ev.title;
  };

  const linesOf = (ev: HrTimelineEvent): string[] => {
    const { metadata } = ev;
    const lines: string[] = [];
    if (metadata.newTitle) lines.push(tc('fromTo', { before: metadata.previousTitle ?? '-', after: metadata.newTitle }));
    if (salaryVisible) {
      const amount = (value: string) => money.format(value, metadata.currency);
      if (metadata.newPayRate) {
        lines.push(
          metadata.previousPayRate
            ? tc('fromTo', { before: amount(metadata.previousPayRate), after: amount(metadata.newPayRate) })
            : amount(metadata.newPayRate),
        );
      }
      // Hourly and piece-rate terms carry a zero base wage: the terms table has their rate.
      if (ev.kind === 'employment_started' && metadata.baseWage && /[1-9]/.test(metadata.baseWage)) {
        lines.push(amount(metadata.baseWage));
      }
      if (ev.kind === 'addendum_issued' && ev.subtitle) lines.push(ev.subtitle);
    }
    if (metadata.extendedUntil) lines.push(t('extendedUntil', { date: f.date(metadata.extendedUntil) }));
    return lines;
  };

  const renderEvent = (ev: HrTimelineEvent, ahead: boolean) => {
    const status = changeStatus(ev);
    const addendumId = ev.metadata.contractAddendumId;
    const request = status ? requests.data?.items?.find((item) => item.id === ev.refId) : undefined;
    return (
      <li
        key={ev.id}
        className="space-y-2 rounded-md border p-3 text-sm"
        data-testid={ahead ? 'hr-lifecycle-upcoming-row' : 'hr-lifecycle-row'}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">{t(`kinds.${ev.kind}`)}</Badge>
            <span className="font-medium text-foreground">{titleOf(ev)}</span>
            {status && <Badge variant={JOB_PAY_STATUS_BADGE[status]}>{tc(`statuses.${status}`)}</Badge>}
          </div>
          <span className="text-xs text-muted-foreground tabular-nums">{f.date(ev.occurredOn)}</span>
        </div>
        {(request ? [] : linesOf(ev)).map((line) => (
          <p key={line} className="text-xs text-muted-foreground tabular-nums">
            {line}
          </p>
        ))}
        {request && (
          <>
            <HrJobPayChangeDetails change={request} showPay={salaryVisible} />
            {ahead && <HrJobPayChangeActions change={request} />}
          </>
        )}
        {status && addendumId && (
          <HrJobPayChangeAddendumHandoff
            employee={employee}
            employer={employer}
            addendumId={addendumId}
            status={status}
            signEnabled={signEnabled}
          />
        )}
      </li>
    );
  };

  return (
    <Card className="block space-y-4 p-4" data-testid="hr-lifecycle-timeline">
      <div>
        <h3 className="text-sm font-semibold text-foreground">{t('lifecycleTitle')}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t('lifecycleSubtitle')}</p>
      </div>
      {q.isPending ? (
        <TableSkeleton columns={3} rows={3} />
      ) : q.error ? (
        <LoadError error={q.error} refetch={q.refetch} isFetching={q.isFetching} />
      ) : (
        <>
          {requests.error && (
            <LoadError error={requests.error} refetch={requests.refetch} isFetching={requests.isFetching} />
          )}
          {upcoming.length > 0 && (
            <section
              className="space-y-2 rounded-md bg-muted/40 p-3"
              aria-label={t('upcomingTitle')}
              data-testid="hr-lifecycle-upcoming"
            >
              <h4 className="text-sm font-medium text-foreground">{t('upcomingTitle')}</h4>
              <ul className="space-y-2">{upcoming.map((ev) => renderEvent(ev, true))}</ul>
            </section>
          )}
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('filterLabel')}>
            {LIFECYCLE_FILTERS.map((item) => (
              <Button
                key={item}
                type="button"
                size="xs"
                variant={filter === item ? 'default' : 'outline'}
                className="min-h-11"
                aria-pressed={filter === item}
                onClick={() => setFilter(item)}
                data-testid={`hr-lifecycle-filter-${item}`}
              >
                {t(`filters.${item}`)}
              </Button>
            ))}
          </div>
          {shown.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="hr-lifecycle-empty">
              {filter === 'all' ? t('empty') : t('emptyFilter')}
            </p>
          ) : (
            <ol className="space-y-2" data-testid="hr-lifecycle-list">
              {shown.map((ev) => renderEvent(ev, false))}
            </ol>
          )}
        </>
      )}
    </Card>
  );
}
