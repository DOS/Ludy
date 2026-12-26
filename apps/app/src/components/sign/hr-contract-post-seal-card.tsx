// SPDX-License-Identifier: AGPL-3.0-only
// Confidential-safe post-seal HR contract date sync card for sealed hr_contract envelopes (#13042, Wave 54D).
// Strictly gated on sourceKind === 'hr_contract', owner/admin role (isHrPrivilegedRole), and installedModules().includes('hr').
// Explicitly zero AI calls (0 LLM tokens); all writes are explicit human clicks through Runtime.execute() via sign.obligation.upsert.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import type { HrEmployeeSummary } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import { signApi, type SignEnvelopeObligationRecordContract } from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HR_EMPLOYEE_LIST_LIMIT = 500;

export interface HrContractPostSealCardProps {
  slug: string;
  envelope: {
    id: string;
    title: string;
    status: string;
    sealStatus: string | null;
    sourceKind: string;
    sourceId: string | null;
    completedAt?: string | null;
  };
  role: string | null | undefined;
}

export interface HrContractDateSummary {
  effectiveDate: string | null;
  probationEndDate: string | null;
  expiryDate: string | null;
  isIndefiniteTerm: boolean;
  datesConfirmed: boolean;
}

export type HrContractReminderKind = 'probation' | 'expiry';

export function isHrPrivilegedRole(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

function safeInstalledModules(): string[] {
  try {
    const mods = installedModules();
    return Array.isArray(mods) ? mods : [];
  } catch {
    return [];
  }
}

export function canShowHrContractPostSealCard(input: {
  status: string;
  sealStatus: string | null;
  sourceKind: string;
  role: string | null | undefined;
  modules?: readonly string[] | undefined;
}): boolean {
  if (input.status !== 'completed' || input.sealStatus !== 'sealed') return false;
  if (input.sourceKind !== 'hr_contract') return false;
  if (!isHrPrivilegedRole(input.role)) return false;
  const activeModules = input.modules ?? safeInstalledModules();
  return activeModules.includes('hr');
}

function normalizeIsoDay(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return ISO_DAY_RE.test(trimmed) ? trimmed : null;
}

/**
 * Matches a sealed hr_contract envelope to its exact HR employee record using sourceId only
 * (active employment terms ID first, then employee ID). Never guesses by display name so
 * confidential employee contract dates are never attributed to the wrong person.
 *
 * Note: Issue #13042 is strictly apps/app-only (0 shared-core/backend edits), so lookup uses
 * the existing `hr.payroll.employees.list` read. Future-dated or superseded employment rows
 * (where `emp.current` is null or points to another term) fall back cleanly to the Ludy HR
 * contracts directory link rather than misattributing another person's dates.
 */
export function resolveHrContractEmployeeMatch(
  employees: readonly HrEmployeeSummary[],
  sourceId: string | null | undefined,
): HrEmployeeSummary | null {
  const cleanSourceId = typeof sourceId === 'string' ? sourceId.trim() : '';
  if (!cleanSourceId) return null;
  const byTerms = employees.find((emp) => emp.current?.id === cleanSourceId);
  if (byTerms) return byTerms;
  return employees.find((emp) => emp.id === cleanSourceId) ?? null;
}

export function resolveHrContractDateSummary(input: {
  employee: HrEmployeeSummary | null;
  obligation: SignEnvelopeObligationRecordContract | null;
}): HrContractDateSummary {
  const isIndefiniteContract = input.employee?.current?.contractType === 'indefinite';
  const effectiveDate =
    normalizeIsoDay(input.employee?.current?.effectiveFrom) ??
    normalizeIsoDay(input.obligation?.effectiveDate);
  const probationEndDate = normalizeIsoDay(input.employee?.current?.probationEndOn);
  const expiryDate = isIndefiniteContract
    ? null
    : (normalizeIsoDay(input.employee?.current?.contractEndOn) ??
      normalizeIsoDay(input.obligation?.expiryDate));
  const isIndefiniteTerm = Boolean(isIndefiniteContract);
  const hasAnyConfirmableDate = Boolean(effectiveDate || expiryDate || isIndefiniteTerm);
  const datesConfirmed = Boolean(
    hasAnyConfirmableDate &&
      input.obligation?.status === 'confirmed' &&
      (!effectiveDate || input.obligation.effectiveDate === effectiveDate) &&
      (isIndefiniteTerm
        ? input.obligation.expiryDate === null
        : !expiryDate || input.obligation.expiryDate === expiryDate),
  );
  return {
    effectiveDate,
    probationEndDate,
    expiryDate,
    isIndefiniteTerm,
    datesConfirmed,
  };
}

const REMINDER_PREFIXES: Record<HrContractReminderKind, readonly string[]> = {
  probation: ['đánh giá hết thử việc', 'probation review'],
  expiry: ['rà soát hết hạn hđlđ', 'labor contract expiry review'],
};

function normalizeReminderTitle(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function buildHrContractReminderTitle(
  kind: HrContractReminderKind,
  displayName: string | null | undefined,
  labels: {
    probationPrefix: string;
    expiryPrefix: string;
    fallbackEmployee: string;
  },
): string {
  const subject = displayName?.trim() || labels.fallbackEmployee;
  const prefix = kind === 'probation' ? labels.probationPrefix : labels.expiryPrefix;
  return `${prefix}: ${subject}`.slice(0, 300);
}

/**
 * Detects an existing deterministic HR contract reminder by kind + dueDate across both VI/EN
 * prefixes (independent of locale switches or employee display-name edits).
 */
export function hasHrContractReminder(
  obligation: SignEnvelopeObligationRecordContract | null,
  kind: HrContractReminderKind,
  dueDate: string | null,
): boolean {
  if (!obligation || !dueDate) return false;
  const prefixes = REMINDER_PREFIXES[kind];
  return obligation.obligations.some((item) => {
    if (normalizeIsoDay(item.dueDate) !== dueDate) return false;
    const normalized = normalizeReminderTitle(item.title);
    return prefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}:`));
  });
}

export function buildHrContractObligationUpsertInput(input: {
  envelopeId: string;
  existingObligation: SignEnvelopeObligationRecordContract | null;
  employee: HrEmployeeSummary | null;
  dates: Pick<HrContractDateSummary, 'effectiveDate' | 'expiryDate' | 'isIndefiniteTerm'>;
  applyDates: boolean;
  reminder?: { kind: HrContractReminderKind; title: string; dueDate: string } | null | undefined;
}): Parameters<typeof signApi.upsertObligation>[0] {
  const existing = input.existingObligation;
  const preservedItems: Array<{
    id?: string;
    title: string;
    dueDate?: string | null;
    status?: 'pending' | 'completed';
    pageNumber?: number | null;
    quoteExcerpt?: string | null;
    proposedByAi?: boolean;
  }> = (existing?.obligations ?? []).map((item) => ({
    id: item.id,
    title: item.title,
    dueDate: item.dueDate,
    status: item.status,
    pageNumber: item.pageNumber,
    quoteExcerpt: item.quoteExcerpt,
    proposedByAi: item.proposedByAi,
  }));

  if (
    input.reminder &&
    !hasHrContractReminder(existing, input.reminder.kind, input.reminder.dueDate)
  ) {
    preservedItems.push({
      title: input.reminder.title.slice(0, 300),
      dueDate: input.reminder.dueDate,
      status: 'pending',
      pageNumber: null,
      quoteExcerpt: null,
      proposedByAi: false,
    });
  }

  const nextEffectiveDate = input.applyDates
    ? (input.dates.effectiveDate ?? existing?.effectiveDate ?? null)
    : (existing?.effectiveDate ?? null);
  const nextExpiryDate = input.applyDates
    ? (input.dates.isIndefiniteTerm ? null : (input.dates.expiryDate ?? existing?.expiryDate ?? null))
    : (existing?.expiryDate ?? null);

  // Strictly preserve existing commercial fields without ever writing salary or wage figures into contractValue.
  return {
    envelopeId: input.envelopeId,
    counterpartyName: existing?.counterpartyName ?? input.employee?.displayName ?? null,
    counterpartyTaxCode: existing?.counterpartyTaxCode ?? null,
    effectiveDate: nextEffectiveDate,
    expiryDate: nextExpiryDate,
    renewalNoticeDays: existing?.renewalNoticeDays ?? null,
    autoRenew: existing?.autoRenew ?? false,
    contractValue: existing?.contractValue ?? null,
    currency: existing?.currency ?? 'VND',
    obligations: preservedItems,
  };
}

export function HrContractPostSealCard({ slug, envelope, role }: HrContractPostSealCardProps) {
  const t = useTranslations('sign.hrPostSeal');
  const f = useFormat();
  useModulesVersion();

  const eligible = canShowHrContractPostSealCard({
    status: envelope.status,
    sealStatus: envelope.sealStatus,
    sourceKind: envelope.sourceKind,
    role,
  });

  const employeesProcedure = (
    orpc as {
      hr?: { payroll?: { employees?: { list?: typeof orpc.hr.payroll.employees.list } } };
    } | undefined
  )?.hr?.payroll?.employees?.list;

  const employeesQuery = useQuery(
    employeesProcedure
      ? {
          ...employeesProcedure.queryOptions({
            input: { status: 'all', limit: HR_EMPLOYEE_LIST_LIMIT },
          }),
          enabled: eligible,
          retry: false,
        }
      : {
          queryKey: ['hr', 'payroll', 'employees', 'list', 'noop'],
          queryFn: async () => [] as HrEmployeeSummary[],
          enabled: false,
        },
  );

  const obligationQuery = useQuery({
    queryKey: ['sign', 'obligation', envelope.id],
    queryFn: () => signApi.getObligation(envelope.id),
    enabled: eligible,
    retry: false,
  });

  const matchedEmployee = useMemo(
    () => resolveHrContractEmployeeMatch(employeesQuery.data ?? [], envelope.sourceId),
    [employeesQuery.data, envelope.sourceId],
  );

  const obligation = obligationQuery.data?.obligation ?? null;

  const dates = useMemo(
    () => resolveHrContractDateSummary({ employee: matchedEmployee, obligation }),
    [matchedEmployee, obligation],
  );

  const reminderLabels = useMemo(
    () => ({
      probationPrefix: t('probationReminderPrefix'),
      expiryPrefix: t('expiryReminderPrefix'),
      fallbackEmployee: t('fallbackEmployeeLabel'),
    }),
    [t],
  );

  const probationReminderTitle = useMemo(
    () => buildHrContractReminderTitle('probation', matchedEmployee?.displayName, reminderLabels),
    [matchedEmployee?.displayName, reminderLabels],
  );

  const expiryReminderTitle = useMemo(
    () => buildHrContractReminderTitle('expiry', matchedEmployee?.displayName, reminderLabels),
    [matchedEmployee?.displayName, reminderLabels],
  );

  const probationReminderExists = hasHrContractReminder(
    obligation,
    'probation',
    dates.probationEndDate,
  );
  const expiryReminderExists = hasHrContractReminder(
    obligation,
    'expiry',
    dates.expiryDate,
  );

  const syncMutation = useMutation({
    mutationFn: async (action: { kind: 'confirm_dates' | 'probation_reminder' | 'expiry_reminder' }) => {
      const latestRecord = (await signApi.getObligation(envelope.id)).obligation ?? null;
      if (latestRecord?.proposal) {
        throw new Error(t('pendingProposalBlockedHint'));
      }
      const reminder =
        action.kind === 'probation_reminder' && dates.probationEndDate
          ? { kind: 'probation' as const, title: probationReminderTitle, dueDate: dates.probationEndDate }
          : action.kind === 'expiry_reminder' && dates.expiryDate
            ? { kind: 'expiry' as const, title: expiryReminderTitle, dueDate: dates.expiryDate }
            : null;
      const payload = buildHrContractObligationUpsertInput({
        envelopeId: envelope.id,
        existingObligation: latestRecord,
        employee: matchedEmployee,
        dates,
        applyDates: action.kind === 'confirm_dates',
        reminder,
      });
      await signApi.upsertObligation(payload);
      return action.kind;
    },
    onSuccess: async (kind) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['sign', 'obligation', envelope.id] }),
        queryClient.invalidateQueries({ queryKey: ['sign', 'renewals'] }),
        queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
      ]);
      if (kind === 'probation_reminder') {
        toast(t('probationReminderCreatedToast'));
      } else if (kind === 'expiry_reminder') {
        toast(t('expiryReminderCreatedToast'));
      } else {
        toast(t('datesConfirmedToast'));
      }
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  if (!eligible) return null;

  const hasConfirmableDates = Boolean(dates.effectiveDate || dates.expiryDate || dates.isIndefiniteTerm);
  const hasPendingProposal = Boolean(obligation?.proposal);
  const writesUnavailable =
    hasPendingProposal ||
    obligationQuery.isPending ||
    obligationQuery.isError ||
    employeesQuery.isPending ||
    employeesQuery.isError;
  const employeeMeta = [matchedEmployee?.jobTitle, matchedEmployee?.departmentName]
    .filter((part): part is string => Boolean(part && part.trim().length > 0))
    .join(' · ');

  return (
    <Card className="min-w-0" data-testid="hr-contract-post-seal-card">
      <CardHeader className="space-y-2 pb-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary" data-testid="hr-contract-post-seal-admin-badge">
            {t('confidentialBadge')}
          </Badge>
          <Badge variant="outline" data-testid="hr-contract-post-seal-zero-ai-badge">
            {t('zeroAiBadge')}
          </Badge>
        </div>
        <div className="min-w-0 space-y-1">
          <CardTitle className="text-sm [overflow-wrap:anywhere]">{t('title')}</CardTitle>
          <CardDescription className="text-xs [overflow-wrap:anywhere]">
            {t('subtitle')}
          </CardDescription>
        </div>
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        {matchedEmployee ? (
          <div
            className="min-w-0 rounded-md border border-border bg-muted/20 p-2.5 space-y-0.5"
            data-testid="hr-contract-post-seal-employee"
          >
            <p className="text-xs text-muted-foreground">{t('employeeLabel')}</p>
            <p className="font-medium text-foreground [overflow-wrap:anywhere]">
              {matchedEmployee.displayName}
            </p>
            {employeeMeta ? (
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {employeeMeta}
              </p>
            ) : null}
          </div>
        ) : employeesQuery.isError ? (
          <div data-testid="hr-contract-post-seal-employee-error">
            <ErrorText>{errorMessage(employeesQuery.error)}</ErrorText>
          </div>
        ) : (
          <p
            className="rounded-md border border-border bg-muted/20 p-2.5 text-muted-foreground [overflow-wrap:anywhere]"
            data-testid="hr-contract-post-seal-unlinked-note"
          >
            {employeesQuery.isPending ? t('loadingEmployeeHint') : t('unlinkedEmployeeHint')}
          </p>
        )}

        <dl
          className="grid grid-cols-1 gap-2 sm:grid-cols-3"
          data-testid="hr-contract-post-seal-dates"
        >
          <div className="min-w-0 rounded-md border border-border bg-background p-2.5 space-y-0.5">
            <dt className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {t('effectiveDateLabel')}
            </dt>
            <dd
              className="font-medium tabular-nums text-foreground [overflow-wrap:anywhere]"
              data-testid="hr-contract-date-effective"
            >
              {dates.effectiveDate ? f.date(dates.effectiveDate) : t('notSetValue')}
            </dd>
          </div>

          <div className="min-w-0 rounded-md border border-border bg-background p-2.5 space-y-0.5">
            <dt className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {t('probationEndLabel')}
            </dt>
            <dd
              className="font-medium tabular-nums text-foreground [overflow-wrap:anywhere]"
              data-testid="hr-contract-date-probation"
            >
              {dates.probationEndDate ? f.date(dates.probationEndDate) : t('notApplicableValue')}
            </dd>
          </div>

          <div className="min-w-0 rounded-md border border-border bg-background p-2.5 space-y-0.5">
            <dt className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {t('expiryDateLabel')}
            </dt>
            <dd
              className="font-medium tabular-nums text-foreground [overflow-wrap:anywhere]"
              data-testid="hr-contract-date-expiry"
            >
              {dates.expiryDate
                ? f.date(dates.expiryDate)
                : dates.isIndefiniteTerm
                  ? t('indefiniteTermValue')
                  : t('notSetValue')}
            </dd>
          </div>
        </dl>

        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {matchedEmployee ? (
            <Link
              to="/$slug/hr/employees"
              params={{ slug }}
              search={{ employeeId: matchedEmployee.id, tab: 'contracts' }}
              className={cn(
                buttonVariants({ variant: 'default', size: 'sm' }),
                'min-h-11 justify-center text-center whitespace-normal',
              )}
              data-testid="hr-contract-open-employee-link"
            >
              {t('openEmployeeRecordButton')}
            </Link>
          ) : (
            <Link
              to="/$slug/hr/employees"
              params={{ slug }}
              search={{ tab: 'contracts' }}
              className={cn(
                buttonVariants({ variant: 'default', size: 'sm' }),
                'min-h-11 justify-center text-center whitespace-normal',
              )}
              data-testid="hr-contract-open-employee-link"
            >
              {t('openHrContractsButton')}
            </Link>
          )}

          {hasConfirmableDates ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 whitespace-normal"
              disabled={dates.datesConfirmed || writesUnavailable || syncMutation.isPending}
              loading={syncMutation.isPending && syncMutation.variables?.kind === 'confirm_dates'}
              onClick={() => syncMutation.mutate({ kind: 'confirm_dates' })}
              data-testid="hr-contract-confirm-dates-btn"
            >
              {dates.datesConfirmed ? t('datesConfirmedButton') : t('confirmDatesButton')}
            </Button>
          ) : null}

          {dates.probationEndDate ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 whitespace-normal"
              disabled={probationReminderExists || writesUnavailable || syncMutation.isPending}
              loading={syncMutation.isPending && syncMutation.variables?.kind === 'probation_reminder'}
              onClick={() => syncMutation.mutate({ kind: 'probation_reminder' })}
              data-testid="hr-contract-probation-reminder-btn"
            >
              {probationReminderExists
                ? t('probationReminderSetButton')
                : t('createProbationReminderButton')}
            </Button>
          ) : null}

          {dates.expiryDate ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 whitespace-normal"
              disabled={expiryReminderExists || writesUnavailable || syncMutation.isPending}
              loading={syncMutation.isPending && syncMutation.variables?.kind === 'expiry_reminder'}
              onClick={() => syncMutation.mutate({ kind: 'expiry_reminder' })}
              data-testid="hr-contract-expiry-reminder-btn"
            >
              {expiryReminderExists
                ? t('expiryReminderSetButton')
                : t('createExpiryReminderButton')}
            </Button>
          ) : null}
        </div>

        {hasPendingProposal ? (
          <p
            className="rounded-md border border-border bg-muted/20 p-2.5 text-muted-foreground [overflow-wrap:anywhere]"
            data-testid="hr-contract-pending-proposal-hint"
          >
            {t('pendingProposalBlockedHint')}
          </p>
        ) : null}

        {obligationQuery.error ? <ErrorText>{errorMessage(obligationQuery.error)}</ErrorText> : null}
        {syncMutation.error ? <ErrorText>{errorMessage(syncMutation.error)}</ErrorText> : null}

        <p
          className="border-t border-border/60 pt-2 text-xs text-muted-foreground [overflow-wrap:anywhere]"
          data-testid="hr-contract-post-seal-nd337-note"
        >
          {t('nd337FooterNote')}
        </p>
      </CardContent>
    </Card>
  );
}
