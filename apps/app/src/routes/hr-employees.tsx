// SPDX-License-Identifier: AGPL-3.0-only
// "Nhân viên", the first screen of the HR app (#2530, payroll plan 6.1): the people payroll is run for, each with the terms in force (contract type, region, base wage), their
// dependents and, for the one person opened, the identity number and the bank account number, which are sealed under the person's own key and opened only here. Owners and admins
// only: the server, the database's policies and the menu all say so. Every read of this data is a sensitive query that leaves an audit row first, so the screen asks once and
// never refetches by itself (no refetch on focus, no polling).
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { startTransition, useEffect, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_CONTRACT_FORMS,
  HR_CONTRACT_TYPES,
  HR_DEPARTMENT_CODE_MAX,
  HR_DEPARTMENT_NAME_MAX,
  HR_JOB_TITLE_MAX,
  HR_LEAVE_REQUEST_STATUSES,
  HR_PAY_BASES,
  HR_PAY_FUNCTIONS,
  HR_PROBATION_ROLE_TIERS,
  HR_REGIONS,
  HR_RELATIONS,
  SIGN_BY_SOURCE_MAX,
  isValidScheduledHoursPerDay,
  vietnamToday,
  type HrContractAlert,
  type HrContractForm,
  type HrContractRenewalMode,
  type HrContractType,
  type HrDepartmentView,
  type HrEmployee,
  type HrEmployeeEdit,
  type HrEmployeeSummary,
  type HrEmploymentTerms,
  type HrEmploymentView,
  type HrLeaveRequestStatus,
  type HrLeaveRequestView,
  type HrPayBasis,
  type HrPayFunction,
  type HrProbationRoleTier,
  type HrRegion,
  type HrRelation,
  type LegalEntity,
  type SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { bankByCode, checkLaborContractTerms, deriveFixedTermEndDateIso, type LaborContractFinding } from '@ludy/l10n-vn';
import { BankSelect } from '../components/bank-select.tsx';
import { HrApprovalPeekSheet } from '../components/hr-approval-peek.tsx';
import { HrEmployeeBulkModal } from '../components/hr-employee-bulk-modal.tsx';
import { HrIdOcrAutofill } from '../components/hr-id-ocr-autofill.tsx';
import { HrContractNd337Notice, HrContractSignHandoff } from '../components/hr-contract-sign-handoff.tsx';
import { HrContractRenewalDrawer } from '../components/hr-contract-renewal-drawer.tsx';
import { LeaveBalancePanel } from '../components/hr-leave-panel.tsx';
import { HrProbationPanel } from '../components/hr-probation-panel.tsx';
import { HrContractLifecyclePanel } from '../components/hr-contract-lifecycle-panel.tsx';
import { HrOffboardingPackCard } from '../components/hr/HrOffboardingPackCard.tsx';
import { HrContractConversionHubPanel } from '../components/hr/HrContractConversionHubPanel.tsx';
import { HrProbationQueuePanel } from '../components/hr-probation-queue-panel.tsx';
import { HrOffboardingHubPanel } from '../components/hr/HrOffboardingHubPanel.tsx';
import { HrOkrPanel } from '../components/hr-okr-panel.tsx';
import { HrOffboardingPanel, HrOneOnOnePanel, HrPulseAdminPanel } from '../components/hr-stage8d-panels.tsx';
import { HrRecordMinutesPanel } from '../components/hr-record-minutes-panel.tsx';
import { SeveranceCalculatorPanel } from '../components/hr-severance-panel.tsx';
import { HrAddendumPanel, HrAssetsLedgerPanel, HrAssetsPanel, HrCareerTimelinePanel, countUnreturnedAssets } from '../components/hr-stage6c-panels.tsx';
import { HrCertificatesWorkspace, HrEmployeeCertificatesPanel } from '../components/hr-certificates-panels.tsx';
import {
  HrEmployeeDocumentsPanel,
  HrEmployeeDocumentsWorkspace,
} from '../components/hr-employee-documents-panels.tsx';
import {
  HrEmployeeRecognitionDisciplinePanel,
  HrRecognitionDisciplineWorkspace,
} from '../components/hr-recognition-discipline-panels.tsx';
import {
  HrAppraisalCyclesPanel,
  HrEmployeeAppraisalPanel,
} from '../components/hr-appraisal-panels.tsx';
import { HrActionFeedPanel } from '../components/hr-action-feed-panel.tsx';
import { HrChatSettingsPanel } from '../components/hr-chat-settings-panel.tsx';
import { HrOnboardingReviewQueue, HrOvertimeReviewQueue } from '../components/hr-stage5b-queues.tsx';
import { DependentRequestQueue, childAge18Status } from '../components/hr-dependents-cards.tsx';
import { HrStage6bApprovalQueues } from '../components/hr-stage6b-cards.tsx';
import { HrStage11cAdminQueues } from '../components/hr-stage11c-cards.tsx';
import { HrTeamDirectoryWorkspace, HrTeammateOverlapAlert } from '../components/hr-team-directory-panel.tsx';
import { signEnvelopePollMs, useSignAppEnabled } from '../components/quote-sign-handoff.tsx';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { DateInput, datesBlockSave, hasInvalidDate } from '../components/date-input.tsx';
import {
  handleOptimisticQueueError,
  isSameOrgContext,
  prepareOptimisticQueueMutation,
  useMountedRef,
} from '../components/hr/hr-optimistic-queue.ts';
import {
  EmployeeDetailSkeleton,
  HrDataTableSkeleton,
  QueueCardsSkeleton,
} from '../components/hr/hr-skeletons.tsx';
import { DataTable, Empty, ErrorText, fieldControl, FieldError, focusFirstInvalid, LoadError, MoneyText, PageCanvas, PageHeader, useFieldErrors } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { useListPeekNav } from '../lib/list-peek-nav.ts';
import { scrollBehavior } from '../lib/media.ts';
import { toast } from '../lib/toast.ts';

const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
// A sensitive read leaves an audit row each time: the screen reads once and again only after its own change.
const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';
const PHONE_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

export interface TermsState {
  effectiveFrom: string;
  contractType: HrContractType;
  region: HrRegion;
  baseWage: string;
  payFunction: HrPayFunction;
  payBasis: HrPayBasis;
  hourlyRate: string;
  pieceRate: string;
  scheduledHoursPerDay: string;
  taxResident: boolean;
  contractForm: HrContractForm | '';
  termMonths: string;
  contractEndOn: string;
  fixedTermSequence: '' | '1' | '2';
  probationRoleTier: HrProbationRoleTier | '';
  probationEndOn: string;
  probationWage: string;
}

export const blankTerms = (): TermsState => ({
  effectiveFrom: vietnamToday(),
  contractType: 'indefinite',
  region: 'I',
  baseWage: '',
  payFunction: 'admin',
  payBasis: 'monthly',
  hourlyRate: '',
  pieceRate: '',
  scheduledHoursPerDay: '',
  taxResident: true,
  contractForm: '',
  termMonths: '',
  contractEndOn: '',
  fixedTermSequence: '',
  probationRoleTier: '',
  probationEndOn: '',
  probationWage: '',
});

export const idNumberOk = (v: string) => v.trim() === '' || /^(\d{10}|\d{12})$/.test(v.trim());
export const workPermitNumberOk = (v: string) => v.trim() === '' || /^[A-Za-z0-9][A-Za-z0-9 ./-]{3,29}$/.test(v.trim());
const wageOk = (v: string) => /^\d{1,16}(\.\d{1,2})?$/.test(v);
const positiveWageOk = (v: string) => wageOk(v) && /[1-9]/.test(v);
export const scheduledHoursOk = (v: string) => v.trim() === '' || isValidScheduledHoursPerDay(v);
export function termsValid(terms: TermsState): boolean {
  if (terms.payBasis === 'hourly') return positiveWageOk(terms.hourlyRate) && scheduledHoursOk(terms.scheduledHoursPerDay);
  if (terms.payBasis === 'piece_rate') return positiveWageOk(terms.pieceRate);
  return wageOk(terms.baseWage);
}

function hasContractDetails(terms: TermsState): boolean {
  return (
    terms.contractForm !== '' ||
    terms.termMonths.trim() !== '' ||
    terms.contractEndOn !== '' ||
    terms.fixedTermSequence !== '' ||
    terms.probationRoleTier !== '' ||
    terms.probationEndOn !== '' ||
    terms.probationWage.trim() !== ''
  );
}

export function buildEmploymentPayload(terms: TermsState): HrEmploymentTerms {
  const termMonthsRaw = terms.termMonths.trim();
  const probationWageRaw = terms.probationWage.trim();
  const scheduledHoursRaw = terms.scheduledHoursPerDay.trim();
  return {
    effectiveFrom: terms.effectiveFrom,
    contractType: terms.contractType,
    region: terms.region,
    baseWage: terms.payBasis === 'monthly' ? terms.baseWage : '0',
    payFunction: terms.payFunction,
    payBasis: terms.payBasis,
    ...(terms.payBasis === 'hourly' && terms.hourlyRate.trim() !== '' ? { hourlyRate: terms.hourlyRate.trim() } : {}),
    ...(terms.payBasis === 'hourly' && scheduledHoursRaw !== '' ? { scheduledHoursPerDay: scheduledHoursRaw } : {}),
    ...(terms.payBasis === 'piece_rate' && terms.pieceRate.trim() !== '' ? { pieceRate: terms.pieceRate.trim() } : {}),
    taxResident: terms.taxResident,
    ...(terms.contractForm !== '' ? { contractForm: terms.contractForm } : {}),
    ...(termMonthsRaw !== '' ? { termMonths: Number(termMonthsRaw) } : {}),
    ...(terms.contractEndOn !== '' ? { contractEndOn: terms.contractEndOn } : {}),
    ...(terms.fixedTermSequence !== '' ? { fixedTermSequence: Number(terms.fixedTermSequence) } : {}),
    ...(terms.probationRoleTier !== '' ? { probationRoleTier: terms.probationRoleTier } : {}),
    ...(terms.probationEndOn !== '' ? { probationEndOn: terms.probationEndOn } : {}),
    ...(probationWageRaw !== '' ? { probationWage: probationWageRaw } : {}),
  };
}

function autoEndDateFor(terms: TermsState): string | null {
  if (terms.contractType !== 'fixed_term' || terms.contractEndOn !== '') return null;
  const raw = terms.termMonths.trim();
  if (!/^\d+$/.test(raw)) return null;
  return deriveFixedTermEndDateIso(terms.effectiveFrom, Number(raw));
}

export function previewContractCheck(terms: TermsState): LaborContractFinding[] {
  if (!hasContractDetails(terms)) return [];
  const termMonthsRaw = terms.termMonths.trim();
  const parsedTermMonths =
    termMonthsRaw === ''
      ? null
      : /^\d+$/.test(termMonthsRaw)
        ? Number(termMonthsRaw)
        : Number.NaN;
  const derivedEndOn = terms.contractEndOn !== '' ? terms.contractEndOn : autoEndDateFor(terms);
  const hasProbation =
    terms.probationRoleTier !== '' || terms.probationEndOn !== '' || terms.probationWage.trim() !== '';
  const contractualWage =
    terms.payBasis === 'hourly'
      ? terms.hourlyRate
      : terms.payBasis === 'piece_rate'
        ? terms.pieceRate
        : terms.baseWage;
  const result = checkLaborContractTerms({
    contractKind: terms.contractType === 'none' ? 'under_one_month' : terms.contractType,
    ...(terms.contractForm !== '' ? { form: terms.contractForm } : {}),
    startDate: terms.effectiveFrom,
    endDate: derivedEndOn,
    termMonths: parsedTermMonths,
    fixedTermSequence: terms.fixedTermSequence === '' ? null : Number(terms.fixedTermSequence),
    ...(wageOk(contractualWage) ? { contractWage: contractualWage } : {}),
    probation: hasProbation
      ? {
          roleTier: terms.probationRoleTier,
          startDate: terms.effectiveFrom,
          endDate: terms.probationEndOn !== '' ? terms.probationEndOn : null,
          wage: terms.probationWage.trim() !== '' ? terms.probationWage.trim() : null,
        }
      : null,
  });
  const findings = [...result.findings];
  if (terms.contractType !== 'fixed_term' && terms.fixedTermSequence !== '') {
    findings.push({
      code: 'invalid_fixed_term_sequence',
      severity: 'error',
      field: 'fixedTermSequence',
      message: 'Fixed-term sequence is only valid for fixed-term contracts.',
      cite: 'Labor Code 2019 Art. 20(2)',
    });
  }
  return findings;
}

function formatContractAlert(t: ReturnType<typeof useTranslations<'hrEmployees'>>, f: ReturnType<typeof useFormat>, alert: HrContractAlert): string {
  const date = alert.targetDate ? f.date(alert.targetDate) : '';
  const days = String(Math.abs(alert.daysRemaining ?? 0));
  switch (alert.code) {
    case 'contract_expired':
    case 'contract_expiring_soon':
    case 'probation_ending_soon':
    case 'work_permit_expired':
    case 'work_permit_expiring_soon':
      return t(`alerts.${alert.code}`, { days, date });
    case 'final_fixed_term_renewal':
    case 'must_convert_to_indefinite':
      return t(`alerts.${alert.code}`);
  }
}

function formatPaySummary(t: ReturnType<typeof useTranslations<'hrEmployees'>>, f: ReturnType<typeof useFormat>, row: HrEmploymentView): string {
  if (row.payBasis === 'hourly') {
    const base = t('hourlyRateUnit', { rate: f.money(row.hourlyRate ?? '0', 'VND') });
    if (row.scheduledHoursPerDay !== null) {
      const hours = row.scheduledHoursPerDay.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
      return t('hourlyRateWithSchedule', { base, hours });
    }
    return base;
  }
  if (row.payBasis === 'piece_rate') return t('pieceRateUnit', { rate: f.money(row.pieceRate ?? '0', 'VND') });
  return f.money(row.baseWage, 'VND');
}

function ContractAlertBadges({ alerts }: { alerts: readonly HrContractAlert[] }) {
  const t = useTranslations('hrEmployees');
  const f = useFormat();
  if (alerts.length === 0) return null;
  return (
    <>
      {alerts.map((alert) => (
        <Badge
          key={`${alert.code}-${alert.targetDate ?? ''}`}
          className="ml-2"
          variant={alert.severity === 'error' ? 'destructive' : 'warning'}
          data-testid={`hr-contract-alert-${alert.code}`}
        >
          {formatContractAlert(t, f, alert)}
        </Badge>
      ))}
    </>
  );
}

function formatContractTermSummary(t: ReturnType<typeof useTranslations<'hrEmployees'>>, f: ReturnType<typeof useFormat>, row: HrEmploymentView): string {
  const parts: string[] = [];
  if (row.termMonths !== null) parts.push(t('termMonthsShort', { months: String(row.termMonths) }));
  if (row.contractEndOn !== null) parts.push(f.date(row.contractEndOn));
  if (row.fixedTermSequence !== null) parts.push(t(`sequenceShort.${String(row.fixedTermSequence) as '1' | '2'}`));
  if (row.contractForm !== null) parts.push(t(`contractForms.${row.contractForm}`));
  return parts.length > 0 ? parts.join(' - ') : '-';
}

function formatProbationSummary(t: ReturnType<typeof useTranslations<'hrEmployees'>>, f: ReturnType<typeof useFormat>, row: HrEmploymentView): string {
  const parts: string[] = [];
  if (row.probationRoleTier !== null) parts.push(t(`probationTiersShort.${row.probationRoleTier}`));
  if (row.probationEndOn !== null) parts.push(f.date(row.probationEndOn));
  if (row.probationWage !== null) parts.push(f.money(row.probationWage, 'VND'));
  return parts.length > 0 ? parts.join(' - ') : '-';
}

export function decodeBase64Bytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function triggerContractPdfDownload(result: { filename: string; contentType: string; pdfBase64: string }): void {
  const bytes = decodeBase64Bytes(result.pdfBase64);
  const blob = new Blob([bytes], { type: result.contentType || 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = result.filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function TermsFields({
  id,
  value,
  onChange,
  defaultExpanded = false,
}: {
  id: string;
  value: TermsState;
  onChange: (patch: Partial<TermsState>) => void;
  defaultExpanded?: boolean;
}) {
  const t = useTranslations('hrEmployees');
  const f = useFormat();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const findings = previewContractCheck(value);
  const errors = findings.filter((item) => item.severity === 'error');
  const warnings = findings.filter((item) => item.severity === 'warning');
  const derivedEnd = autoEndDateFor(value);
  const scheduledHoursInvalid =
    value.scheduledHoursPerDay.trim() !== '' && !scheduledHoursOk(value.scheduledHoursPerDay);
  return (
    <>
      <div className="space-y-1">
        <Label htmlFor={`${id}-from`}>{t('effectiveFrom')}</Label>
        <DateInput id={`${id}-from`} value={value.effectiveFrom} onChange={(v) => onChange({ effectiveFrom: v })} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-contract`}>{t('contractType')}</Label>
        <NativeSelect id={`${id}-contract`} className="w-full max-w-full" value={value.contractType} onChange={(e) => onChange({ contractType: e.target.value as HrContractType })}>
          {HR_CONTRACT_TYPES.map((k) => (
            <NativeSelectOption key={k} value={k}>
              {t(`contracts.${k}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-region`}>{t('region')}</Label>
        <NativeSelect id={`${id}-region`} className="w-full max-w-full" value={value.region} onChange={(e) => onChange({ region: e.target.value as HrRegion })}>
          {HR_REGIONS.map((k) => (
            <NativeSelectOption key={k} value={k}>
              {t('regionOption', { region: k })}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-function`}>{t('payFunction')}</Label>
        <NativeSelect id={`${id}-function`} className="w-full max-w-full" value={value.payFunction} onChange={(e) => onChange({ payFunction: e.target.value as HrPayFunction })}>
          {HR_PAY_FUNCTIONS.map((k) => (
            <NativeSelectOption key={k} value={k}>
              {t(`payFunctions.${k}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-pay-basis`}>{t('payBasis')}</Label>
        <NativeSelect
          id={`${id}-pay-basis`}
          className="w-full max-w-full"
          value={value.payBasis}
          onChange={(e) => onChange({ payBasis: e.target.value as HrPayBasis })}
          data-testid="hr-terms-pay-basis"
        >
          {HR_PAY_BASES.map((k) => (
            <NativeSelectOption key={k} value={k}>
              {t(`payBases.${k}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {value.payBasis === 'monthly' && (
        <div className="space-y-1">
          <Label htmlFor={`${id}-wage`}>{t('baseWage')}</Label>
          <Input id={`${id}-wage`} value={value.baseWage} inputMode="numeric" maxLength={19} onChange={(e) => onChange({ baseWage: e.target.value.replace(/[^\d.]/g, '') })} />
        </div>
      )}
      {value.payBasis === 'hourly' && (
        <>
          <div className="space-y-1">
            <Label htmlFor={`${id}-hourly-rate`}>{t('hourlyRate')}</Label>
            <Input
              id={`${id}-hourly-rate`}
              value={value.hourlyRate}
              inputMode="decimal"
              maxLength={19}
              className="max-md:min-h-11"
              onChange={(e) => onChange({ hourlyRate: e.target.value.replace(/[^\d.]/g, '') })}
              data-testid="hr-terms-hourly-rate"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-scheduled-hours`}>{t('scheduledHoursPerDay')}</Label>
            <Input
              id={`${id}-scheduled-hours`}
              value={value.scheduledHoursPerDay}
              inputMode="decimal"
              maxLength={6}
              placeholder={t('scheduledHoursPerDayPlaceholder')}
              aria-invalid={scheduledHoursInvalid || undefined}
              aria-describedby={
                scheduledHoursInvalid
                  ? `${id}-scheduled-hours-error ${id}-scheduled-hours-hint`
                  : `${id}-scheduled-hours-hint`
              }
              className="max-md:min-h-11"
              onChange={(e) => onChange({ scheduledHoursPerDay: e.target.value.replace(/[^\d.]/g, '') })}
              data-testid="hr-terms-scheduled-hours"
            />
            <FieldError id={`${id}-scheduled-hours`}>
              {scheduledHoursInvalid ? t('scheduledHoursPerDayError') : null}
            </FieldError>
            <p id={`${id}-scheduled-hours-hint`} className="text-xs text-muted-foreground">
              {t('scheduledHoursPerDayHint')}
            </p>
          </div>
        </>
      )}
      {value.payBasis === 'piece_rate' && (
        <div className="space-y-1">
          <Label htmlFor={`${id}-piece-rate`}>{t('pieceRate')}</Label>
          <Input
            id={`${id}-piece-rate`}
            value={value.pieceRate}
            inputMode="decimal"
            maxLength={19}
            onChange={(e) => onChange({ pieceRate: e.target.value.replace(/[^\d.]/g, '') })}
            data-testid="hr-terms-piece-rate"
          />
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor={`${id}-tax-resident`}>{t('taxResidency')}</Label>
        <NativeSelect
          id={`${id}-tax-resident`}
          className="w-full max-w-full"
          value={value.taxResident ? 'resident' : 'non_resident'}
          onChange={(e) => onChange({ taxResident: e.target.value === 'resident' })}
          data-testid="hr-terms-tax-resident"
        >
          <NativeSelectOption value="resident">{t('taxResidencyOptions.resident')}</NativeSelectOption>
          <NativeSelectOption value="non_resident">{t('taxResidencyOptions.non_resident')}</NativeSelectOption>
        </NativeSelect>
      </div>
      <div className="sm:col-span-full space-y-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={PHONE_TARGET}
          aria-expanded={expanded}
          aria-pressed={expanded}
          onClick={() => setExpanded((v) => !v)}
          data-testid="hr-contract-details-toggle"
        >
          {t('contractDetailsToggle')}
        </Button>
        {expanded && (
          <div className="grid gap-3 rounded-md bg-muted/30 p-3 sm:grid-cols-3" data-testid="hr-contract-details-panel">
            <div className="space-y-1">
              <Label htmlFor={`${id}-contract-form`}>{t('contractForm')}</Label>
              <NativeSelect
                id={`${id}-contract-form`}
                value={value.contractForm}
                onChange={(e) => onChange({ contractForm: e.target.value as HrContractForm | '' })}
              >
                <NativeSelectOption value="">{t('contractFormUnset')}</NativeSelectOption>
                {HR_CONTRACT_FORMS.map((k) => (
                  <NativeSelectOption key={k} value={k}>
                    {t(`contractForms.${k}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-term-months`}>{t('termMonths')}</Label>
              <Input
                id={`${id}-term-months`}
                value={value.termMonths}
                inputMode="numeric"
                maxLength={2}
                onChange={(e) => onChange({ termMonths: e.target.value.replace(/\D/g, '') })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-contract-end`}>{t('contractEndOn')}</Label>
              <DateInput
                id={`${id}-contract-end`}
                value={value.contractEndOn}
                onChange={(v) => onChange({ contractEndOn: v })}
              />
              {derivedEnd && (
                <p className="text-xs text-muted-foreground" data-testid="hr-contract-auto-end">
                  {t('autoContractEndHint', { date: f.date(derivedEnd) })}
                </p>
              )}
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-fixed-seq`}>{t('fixedTermSequence')}</Label>
              <NativeSelect
                id={`${id}-fixed-seq`}
                value={value.fixedTermSequence}
                onChange={(e) => onChange({ fixedTermSequence: e.target.value as '' | '1' | '2' })}
              >
                <NativeSelectOption value="">{t('sequenceUnset')}</NativeSelectOption>
                <NativeSelectOption value="1">{t('sequenceOptions.1')}</NativeSelectOption>
                <NativeSelectOption value="2">{t('sequenceOptions.2')}</NativeSelectOption>
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-probation-tier`}>{t('probationRoleTier')}</Label>
              <NativeSelect
                id={`${id}-probation-tier`}
                value={value.probationRoleTier}
                onChange={(e) => onChange({ probationRoleTier: e.target.value as HrProbationRoleTier | '' })}
              >
                <NativeSelectOption value="">{t('probationRoleUnset')}</NativeSelectOption>
                {HR_PROBATION_ROLE_TIERS.map((k) => (
                  <NativeSelectOption key={k} value={k}>
                    {t(`probationTiers.${k}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-probation-end`}>{t('probationEndOn')}</Label>
              <DateInput
                id={`${id}-probation-end`}
                value={value.probationEndOn}
                onChange={(v) => onChange({ probationEndOn: v })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-probation-wage`}>{t('probationWage')}</Label>
              <Input
                id={`${id}-probation-wage`}
                value={value.probationWage}
                inputMode="numeric"
                maxLength={19}
                onChange={(e) => onChange({ probationWage: e.target.value.replace(/[^\d.]/g, '') })}
              />
            </div>
          </div>
        )}
        {errors.length > 0 && (
          <div className="space-y-1" data-testid="hr-contract-validation-errors">
            {errors.map((item, index) => (
              <ErrorText key={`${item.code}-${index}`}>{t(`contractCheck.findings.${item.code}`)}</ErrorText>
            ))}
          </div>
        )}
        {warnings.length > 0 && (
          <div className="space-y-1 text-xs text-warning" data-testid="hr-contract-validation-warnings">
            {warnings.map((item, index) => (
              <p key={`${item.code}-${index}`}>{t(`contractCheck.findings.${item.code}`)}</p>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

export function applyDepartmentDefaultPayFunction(
  terms: TermsState,
  departmentId: string,
  departments: readonly HrDepartmentView[],
  manualOverride: boolean,
): TermsState {
  if (manualOverride) return terms;
  const chosen = departments.find((d) => d.id === departmentId);
  return { ...terms, payFunction: chosen ? chosen.payFunction : 'admin' };
}

export function resolveVisibleDepartmentFilter(
  departmentFilter: string,
  departments: readonly HrDepartmentView[],
  deptLoaded: boolean,
): string {
  if (departmentFilter === '') return '';
  if (deptLoaded && !departments.some((d) => d.id === departmentFilter)) return '';
  return departmentFilter;
}

export function filterDepartmentsForEntity(
  departments: readonly HrDepartmentView[],
  legalEntityId?: string | null,
): HrDepartmentView[] {
  return departments.filter((d) => d.archivedAt === null && (!legalEntityId || d.legalEntityId === legalEntityId));
}

const deptCodeOk = (code: string): boolean => code.trim() === '' || /^[A-Za-z0-9._-]+$/.test(code.trim());

export interface DepartmentEditDraft {
  id: string;
  origName: string;
  origCode: string;
  origPayFunction: HrPayFunction;
  name: string;
  code: string;
  payFunction: HrPayFunction;
}

export function clearEditingDepartmentOnComplete(
  current: DepartmentEditDraft | null,
  completedDepartmentId: string,
): DepartmentEditDraft | null {
  return current?.id === completedDepartmentId ? null : current;
}

export function formatDepartmentFilterOptionLabel(
  department: Pick<HrDepartmentView, 'name' | 'legalEntityId' | 'archivedAt'>,
  entities: readonly Pick<LegalEntity, 'id' | 'name'>[],
  archivedBadge: string,
): string {
  const entityName =
    entities.length > 1 ? entities.find((e) => e.id === department.legalEntityId)?.name : undefined;
  const withEntity = entityName ? `${department.name} - ${entityName}` : department.name;
  return department.archivedAt !== null ? `${withEntity} (${archivedBadge})` : withEntity;
}

export type OrgMemberOption = { userId: string; displayName: string | null; email: string; role: string };

function memberOptionLabel(m: OrgMemberOption): string {
  return m.displayName ? `${m.displayName} (${m.email})` : m.email;
}

function DepartmentManagerSelect({
  department,
  members,
}: {
  department: HrDepartmentView;
  members: readonly OrgMemberOption[];
}) {
  const t = useTranslations('hrEmployees');
  const linkable = members.filter((m) => m.role !== 'viewer');
  const setManager = useMutation({
    mutationFn: (managerUserId: string | null) =>
      client.hr.departments.setManager({ departmentId: department.id, managerUserId }),
    onSuccess: async () => {
      await refresh();
      toast(t('toast.departmentManagerUpdated'));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });
  return (
    <div className="space-y-1 sm:col-span-3">
      <Label htmlFor="hr-dept-edit-manager">{t('departments.manager')}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          id="hr-dept-edit-manager"
          className={PHONE_SELECT_TARGET}
          value={department.managerUserId ?? ''}
          disabled={setManager.isPending}
          onChange={(e) => setManager.mutate(e.target.value || null)}
          data-testid="hr-dept-edit-manager"
        >
          <NativeSelectOption value="">{t('departments.noManager')}</NativeSelectOption>
          {department.managerUserId && !linkable.some((m) => m.userId === department.managerUserId) && (
            <NativeSelectOption value={department.managerUserId} disabled>
              {department.managerName ?? department.managerUserId}
            </NativeSelectOption>
          )}
          {linkable.map((m) => (
            <NativeSelectOption key={m.userId} value={m.userId}>
              {memberOptionLabel(m)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {setManager.error && <ErrorText>{errorMessage(setManager.error)}</ErrorText>}
      </div>
    </div>
  );
}

export function DepartmentsSection({
  departments,
  entities,
  members = [],
  showArchived,
  onShowArchivedChange,
  loading = false,
  error = null,
}: {
  departments: readonly HrDepartmentView[];
  entities?: readonly LegalEntity[];
  members?: readonly OrgMemberOption[];
  showArchived: boolean;
  onShowArchivedChange: (next: boolean) => void;
  loading?: boolean;
  error?: unknown;
}) {
  const t = useTranslations('hrEmployees');
  const f = useFormat();
  const entityList = entities ?? [];
  const defaultEntityId = entityList.find((x) => x.isDefault)?.id ?? entityList[0]?.id ?? '';
  const entityNameById = new Map(entityList.map((e) => [e.id, e.name]));
  const [adding, setAdding] = useState(false);
  const [newLegalEntityId, setNewLegalEntityId] = useState('');
  const [newName, setNewName] = useState('');
  const [newCode, setNewCode] = useState('');
  const [newPayFunction, setNewPayFunction] = useState<HrPayFunction>('admin');
  const targetNewEntityId = newLegalEntityId || defaultEntityId;
  const [editing, setEditing] = useState<DepartmentEditDraft | null>(null);

  const createDept = useMutation({
    mutationFn: () =>
      client.hr.departments.add({
        ...(targetNewEntityId ? { legalEntityId: targetNewEntityId } : {}),
        name: newName.trim(),
        ...(newCode.trim() ? { code: newCode.trim() } : {}),
        payFunction: newPayFunction,
      }),
    onSuccess: async () => {
      await refresh();
      setAdding(false);
      setNewLegalEntityId('');
      setNewName('');
      setNewCode('');
      setNewPayFunction('admin');
      toast(t('toast.departmentAdded'));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const updateDept = useMutation({
    mutationFn: (draft: DepartmentEditDraft) => {
      const trimmedName = draft.name.trim();
      const trimmedCode = draft.code.trim();
      return client.hr.departments.edit({
        departmentId: draft.id,
        ...(trimmedName !== draft.origName ? { name: trimmedName } : {}),
        ...(trimmedCode !== draft.origCode ? { code: trimmedCode === '' ? null : trimmedCode } : {}),
        ...(draft.payFunction !== draft.origPayFunction ? { payFunction: draft.payFunction } : {}),
      });
    },
    onSuccess: async (_data, draft) => {
      await refresh();
      setEditing((current) => clearEditingDepartmentOnComplete(current, draft.id));
      toast(t('toast.departmentUpdated'));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const archiveDept = useMutation({
    mutationFn: (departmentId: string) => client.hr.departments.archive({ departmentId }),
    onSuccess: async (_data, departmentId) => {
      await refresh();
      setEditing((current) => clearEditingDepartmentOnComplete(current, departmentId));
      toast(t('toast.departmentArchived'));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const editChanged =
    editing !== null &&
    (editing.name.trim() !== editing.origName ||
      editing.code.trim() !== editing.origCode ||
      editing.payFunction !== editing.origPayFunction);

  return (
    <Card className="mb-6 block p-4" data-testid="hr-departments-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('departments.title')}</h2>
          <p className="text-xs text-muted-foreground">{t('departments.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <Checkbox
              checked={showArchived}
              onCheckedChange={(checked) => onShowArchivedChange(Boolean(checked))}
              data-testid="hr-departments-show-archived"
            />
            {t('departments.showArchived')}
          </label>
          <Button
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            disabled={adding}
            onClick={() => {
              if (!updateDept.isPending) updateDept.reset();
              setEditing(null);
              setAdding(true);
            }}
            data-testid="hr-department-new"
          >
            {t('departments.new')}
          </Button>
        </div>
      </div>

      {adding && (
        <div className="mt-4 grid gap-3 rounded-md bg-muted/30 p-3 sm:grid-cols-3" data-testid="hr-department-add-form">
          {entityList.length > 1 && (
            <div className="space-y-1">
              <Label htmlFor="hr-dept-add-legal-entity">{t('legalEntity')}</Label>
              <NativeSelect
                id="hr-dept-add-legal-entity"
                value={targetNewEntityId}
                onChange={(e) => setNewLegalEntityId(e.target.value)}
                data-testid="hr-dept-add-legal-entity"
              >
                {entityList.map((entity) => (
                  <NativeSelectOption key={entity.id} value={entity.id}>
                    {entity.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="hr-dept-add-name">{t('departments.name')}</Label>
            <Input
              id="hr-dept-add-name"
              value={newName}
              maxLength={HR_DEPARTMENT_NAME_MAX}
              onChange={(e) => setNewName(e.target.value)}
              data-testid="hr-dept-add-name"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dept-add-code">{t('departments.code')}</Label>
            <Input
              id="hr-dept-add-code"
              value={newCode}
              maxLength={HR_DEPARTMENT_CODE_MAX}
              onChange={(e) => setNewCode(e.target.value)}
              data-testid="hr-dept-add-code"
            />
            <p className="text-xs text-muted-foreground">{t('departments.codeHint')}</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dept-add-function">{t('departments.defaultPayFunction')}</Label>
            <NativeSelect
              id="hr-dept-add-function"
              value={newPayFunction}
              onChange={(e) => setNewPayFunction(e.target.value as HrPayFunction)}
              data-testid="hr-dept-add-pay-function"
            >
              {HR_PAY_FUNCTIONS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`payFunctions.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {createDept.error && (
            <div className="sm:col-span-3">
              <ErrorText>{errorMessage(createDept.error)}</ErrorText>
            </div>
          )}
          <div className="flex flex-wrap gap-2 sm:col-span-3">
            <Button
              size="sm"
              className={PHONE_TARGET}
              loading={createDept.isPending}
              disabled={newName.trim() === '' || !deptCodeOk(newCode)}
              onClick={() => createDept.mutate()}
              data-testid="hr-dept-add-save"
            >
              {t('save')}
            </Button>
            <Button size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => setAdding(false)}>
              {t('cancel')}
            </Button>
          </div>
        </div>
      )}

      {editing && (
        <div className="mt-4 grid gap-3 rounded-md bg-muted/30 p-3 sm:grid-cols-3" data-testid="hr-department-edit-form">
          <div className="space-y-1">
            <Label htmlFor="hr-dept-edit-name">{t('departments.name')}</Label>
            <Input
              id="hr-dept-edit-name"
              value={editing.name}
              maxLength={HR_DEPARTMENT_NAME_MAX}
              onChange={(e) => setEditing((cur) => (cur ? { ...cur, name: e.target.value } : null))}
              data-testid="hr-dept-edit-name"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dept-edit-code">{t('departments.code')}</Label>
            <Input
              id="hr-dept-edit-code"
              value={editing.code}
              maxLength={HR_DEPARTMENT_CODE_MAX}
              onChange={(e) => setEditing((cur) => (cur ? { ...cur, code: e.target.value } : null))}
              data-testid="hr-dept-edit-code"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dept-edit-function">{t('departments.defaultPayFunction')}</Label>
            <NativeSelect
              id="hr-dept-edit-function"
              value={editing.payFunction}
              onChange={(e) => setEditing((cur) => (cur ? { ...cur, payFunction: e.target.value as HrPayFunction } : null))}
              data-testid="hr-dept-edit-pay-function"
            >
              {HR_PAY_FUNCTIONS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`payFunctions.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {members.length > 0 && (() => {
            const currentDept = departments.find((d) => d.id === editing.id);
            return currentDept ? <DepartmentManagerSelect department={currentDept} members={members} /> : null;
          })()}
          {updateDept.error !== null && updateDept.error !== undefined && updateDept.variables?.id === editing.id && (
            <div className="sm:col-span-3">
              <ErrorText>{errorMessage(updateDept.error)}</ErrorText>
            </div>
          )}
          <div className="flex flex-wrap gap-2 sm:col-span-3">
            <Button
              size="sm"
              className={PHONE_TARGET}
              loading={updateDept.isPending && updateDept.variables?.id === editing.id}
              disabled={editing.name.trim() === '' || !deptCodeOk(editing.code) || !editChanged || updateDept.isPending}
              onClick={() => updateDept.mutate(editing)}
              data-testid="hr-dept-edit-save"
            >
              {t('save')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => {
                if (!updateDept.isPending) updateDept.reset();
                setEditing(null);
              }}
            >
              {t('cancel')}
            </Button>
          </div>
        </div>
      )}

      {(!editing || updateDept.variables?.id !== editing.id) && updateDept.error !== null && updateDept.error !== undefined && (
        <ErrorText>{errorMessage(updateDept.error)}</ErrorText>
      )}
      {archiveDept.error && <ErrorText>{errorMessage(archiveDept.error)}</ErrorText>}

      {loading ? (
        <div className="mt-3">
          <HrDataTableSkeleton columns={5} rows={3} testId="hr-departments-skeleton" />
        </div>
      ) : error ? (
        <div className="mt-3">
          <ErrorText>{errorMessage(error)}</ErrorText>
        </div>
      ) : departments.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="hr-departments-empty">
          {t('departments.emptyHint')}
        </p>
      ) : (
        <div className="mt-3">
          <DataTable
            stacked
            head={[
              t('departments.name'),
              t('departments.defaultPayFunction'),
              t('departments.activeEmployees'),
              t('departments.activeBaseWageTotal'),
              '',
            ]}
            numeric={[2, 3]}
          >
            {departments.map((d) => (
              <TableRow key={d.id} data-testid="hr-department-row">
                <TableCell data-label={t('departments.name')}>
                  <span className="font-medium text-foreground">{d.name}</span>
                  {entityList.length > 1 && entityNameById.has(d.legalEntityId) && (
                    <Badge className="ml-2" variant="outline">
                      {entityNameById.get(d.legalEntityId)}
                    </Badge>
                  )}
                  {d.code && (
                    <Badge className="ml-2" variant="outline">
                      {d.code}
                    </Badge>
                  )}
                  {d.managerName && (
                    <Badge className="ml-2" variant="secondary" data-testid="hr-department-manager-badge">
                      {d.managerName}
                    </Badge>
                  )}
                  {d.archivedAt !== null && (
                    <Badge className="ml-2" variant="secondary">
                      {t('departments.archivedBadge')}
                    </Badge>
                  )}
                </TableCell>
                <TableCell data-label={t('departments.defaultPayFunction')}>{t(`payFunctions.${d.payFunction}`)}</TableCell>
                <TableCell data-label={t('departments.activeEmployees')} className={NUM} data-testid="hr-department-headcount">
                  {d.activeEmployees}
                </TableCell>
                <TableCell data-label={t('departments.activeBaseWageTotal')} className={NUM} data-testid="hr-department-wage-total">
                  {f.money(d.activeBaseWageTotal, 'VND')}
                </TableCell>
                <TableCell className="text-right">
                  {d.archivedAt === null && (
                    <div className="flex justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        disabled={archiveDept.isPending && archiveDept.variables === d.id}
                        onClick={() => {
                          if (!updateDept.isPending) updateDept.reset();
                          setAdding(false);
                          setEditing({
                            id: d.id,
                            origName: d.name,
                            origCode: d.code ?? '',
                            origPayFunction: d.payFunction,
                            name: d.name,
                            code: d.code ?? '',
                            payFunction: d.payFunction,
                          });
                        }}
                        data-testid="hr-department-edit"
                      >
                        {t('departments.edit')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        disabled={updateDept.isPending && updateDept.variables?.id === d.id}
                        loading={archiveDept.isPending && archiveDept.variables === d.id}
                        onClick={() => archiveDept.mutate(d.id)}
                        data-testid="hr-department-archive"
                      >
                        {t('departments.archive')}
                      </Button>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        </div>
      )}
    </Card>
  );
}

export interface EditEmployeeDraft {
  name: string;
  departmentId: string;
  jobTitle: string;
  address: string;
  identity: string;
  account: string;
  bank: string;
  birth: string;
  tax: string;
  insurance: string;
  isForeign: '' | 'true' | 'false';
  workPermitExempt: '' | 'true' | 'false';
  workPermitNumber: string;
  workPermitExpiresOn: string;
  clear: {
    department: boolean;
    jobTitle: boolean;
    address: boolean;
    identity: boolean;
    account: boolean;
    bank: boolean;
    birth: boolean;
    tax: boolean;
    insurance: boolean;
    workPermitNumber: boolean;
    workPermitExpiresOn: boolean;
  };
}

export const blankEditDraft = (): EditEmployeeDraft => ({
  name: '',
  departmentId: '',
  jobTitle: '',
  address: '',
  identity: '',
  account: '',
  bank: '',
  birth: '',
  tax: '',
  insurance: '',
  isForeign: '',
  workPermitExempt: '',
  workPermitNumber: '',
  workPermitExpiresOn: '',
  clear: {
    department: false,
    jobTitle: false,
    address: false,
    identity: false,
    account: false,
    bank: false,
    birth: false,
    tax: false,
    insurance: false,
    workPermitNumber: false,
    workPermitExpiresOn: false,
  },
});

export function hasEditEmployeeChanges(draft: EditEmployeeDraft): boolean {
  return Boolean(
    draft.name.trim() ||
      draft.departmentId ||
      draft.jobTitle.trim() ||
      draft.address.trim() ||
      draft.identity.trim() ||
      draft.account.trim() ||
      draft.bank ||
      draft.birth ||
      draft.tax.trim() ||
      draft.insurance.trim() ||
      draft.isForeign !== '' ||
      draft.workPermitExempt !== '' ||
      draft.workPermitNumber.trim() ||
      draft.workPermitExpiresOn ||
      draft.clear.department ||
      draft.clear.jobTitle ||
      draft.clear.address ||
      draft.clear.identity ||
      draft.clear.account ||
      draft.clear.bank ||
      draft.clear.birth ||
      draft.clear.tax ||
      draft.clear.insurance ||
      draft.clear.workPermitNumber ||
      draft.clear.workPermitExpiresOn,
  );
}

/** Builds the `hr.payroll.employee.edit` payload from an edit draft (`clear` flags emit explicit `null`, empty fields stay omitted). */
export function buildEditPayload(employeeId: string, draft: EditEmployeeDraft): HrEmployeeEdit {
  const payload: HrEmployeeEdit = { employeeId };
  if (draft.name.trim()) payload.displayName = draft.name.trim();
  if (draft.clear.department) payload.departmentId = null;
  else if (draft.departmentId) payload.departmentId = draft.departmentId;
  if (draft.clear.jobTitle) payload.jobTitle = null;
  else if (draft.jobTitle.trim()) payload.jobTitle = draft.jobTitle.trim();
  // A field left empty is not changed; a ticked "clear" sends null, which removes the stored value.
  if (draft.clear.address) payload.address = null;
  else if (draft.address.trim()) payload.address = draft.address.trim();
  if (draft.clear.identity) payload.identityNumber = null;
  else if (draft.identity.trim()) payload.identityNumber = draft.identity.trim();
  if (draft.clear.account) payload.accountNumber = null;
  else if (draft.account.trim()) payload.accountNumber = draft.account.trim();
  if (draft.clear.bank) payload.bankCode = null;
  else if (draft.bank) payload.bankCode = draft.bank;
  if (draft.clear.birth) payload.birthDate = null;
  else if (draft.birth) payload.birthDate = draft.birth;
  if (draft.clear.tax) payload.taxCode = null;
  else if (draft.tax.trim()) payload.taxCode = draft.tax.trim();
  if (draft.clear.insurance) payload.insuranceNumber = null;
  else if (draft.insurance.trim()) payload.insuranceNumber = draft.insurance.trim();
  if (draft.isForeign !== '') payload.isForeign = draft.isForeign === 'true';
  if (draft.workPermitExempt !== '') payload.workPermitExempt = draft.workPermitExempt === 'true';
  if (draft.clear.workPermitNumber) payload.workPermitNumber = null;
  else if (draft.workPermitNumber.trim()) payload.workPermitNumber = draft.workPermitNumber.trim();
  if (draft.clear.workPermitExpiresOn) payload.workPermitExpiresOn = null;
  else if (draft.workPermitExpiresOn) payload.workPermitExpiresOn = draft.workPermitExpiresOn;
  return payload;
}

function ClearStoredCheckbox({
  checked,
  label,
  onChange,
  testId,
}: {
  checked: boolean;
  label: string;
  onChange: (checked: boolean) => void;
  testId?: string;
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
      <Checkbox checked={checked} onCheckedChange={(v) => onChange(Boolean(v))} data-testid={testId} />
      {label}
    </label>
  );
}

export function EditForm({
  employee,
  departments,
  draft,
  onChange,
  pending,
  onSubmit,
  onCancel,
}: {
  employee: Pick<
    HrEmployee,
    | 'status'
    | 'legalEntityId'
    | 'displayName'
    | 'departmentId'
    | 'jobTitle'
    | 'address'
    | 'hasIdentityNumber'
    | 'hasAccountNumber'
    | 'bankCode'
    | 'birthDate'
    | 'taxCode'
    | 'insuranceNumber'
    | 'isForeign'
    | 'workPermitExempt'
    | 'workPermitExpiresOn'
    | 'hasWorkPermitNumber'
  >;
  departments: readonly HrDepartmentView[];
  draft: EditEmployeeDraft;
  onChange: (next: EditEmployeeDraft) => void;
  pending: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('hrEmployees');
  const limited = employee.status !== 'active';
  const fields = useFieldErrors<'taxCode' | 'insuranceNumber' | 'workPermitNumber'>((field) => {
    if (field === 'taxCode') return !draft.clear.tax && !idNumberOk(draft.tax) ? t('taxCodeInvalid') : null;
    if (field === 'insuranceNumber') return !draft.clear.insurance && !idNumberOk(draft.insurance) ? t('insuranceNumberInvalid') : null;
    return !draft.clear.workPermitNumber && !workPermitNumberOk(draft.workPermitNumber) ? t('workPermitNumberInvalid') : null;
  });
  const hasChange = hasEditEmployeeChanges(draft);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!hasChange || pending) return;
    if (!fields.checkAll(['taxCode', 'insuranceNumber', 'workPermitNumber']) || hasInvalidDate(event.currentTarget)) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    onSubmit();
  };
  return (
    <form className="grid gap-3 sm:grid-cols-2" noValidate onSubmit={submit} data-testid="hr-employee-edit-form">
      {!limited && (
        <>
          <div className="space-y-1">
            <Label htmlFor="hr-edit-name">{t('name')}</Label>
            <Input
              id="hr-edit-name"
              value={draft.name}
              maxLength={200}
              placeholder={employee.displayName}
              onChange={(ev) => onChange({ ...draft, name: ev.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-edit-department">{t('departments.field')}</Label>
            <NativeSelect
              id="hr-edit-department"
              value={draft.departmentId}
              disabled={draft.clear.department}
              onChange={(ev) => onChange({ ...draft, departmentId: ev.target.value })}
              data-testid="hr-edit-department"
            >
              <NativeSelectOption value="">{t('departments.keepCurrent')}</NativeSelectOption>
              {filterDepartmentsForEntity(departments, employee.legalEntityId).map((d) => (
                <NativeSelectOption key={d.id} value={d.id}>
                  {d.code ? `${d.name} (${d.code})` : d.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {employee.departmentId !== null && (
              <ClearStoredCheckbox
                checked={draft.clear.department}
                label={t('clearStored')}
                onChange={(checked) => onChange({ ...draft, clear: { ...draft.clear, department: checked } })}
              />
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-edit-job-title">{t('jobTitle')}</Label>
            <Input
              id="hr-edit-job-title"
              value={draft.jobTitle}
              maxLength={HR_JOB_TITLE_MAX}
              placeholder={employee.jobTitle ?? undefined}
              disabled={draft.clear.jobTitle}
              onChange={(ev) => onChange({ ...draft, jobTitle: ev.target.value })}
              data-testid="hr-edit-job-title"
            />
            {employee.jobTitle !== null && (
              <ClearStoredCheckbox
                checked={draft.clear.jobTitle}
                label={t('clearStored')}
                onChange={(checked) => onChange({ ...draft, clear: { ...draft.clear, jobTitle: checked } })}
              />
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-edit-address">{t('address')}</Label>
            <Input
              id="hr-edit-address"
              value={draft.address}
              maxLength={500}
              disabled={draft.clear.address}
              onChange={(ev) => onChange({ ...draft, address: ev.target.value })}
            />
            {employee.address !== null && (
              <ClearStoredCheckbox
                checked={draft.clear.address}
                label={t('clearStored')}
                onChange={(checked) => onChange({ ...draft, clear: { ...draft.clear, address: checked } })}
              />
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-edit-identity">{t('identityNumber')}</Label>
            <Input
              id="hr-edit-identity"
              value={draft.identity}
              maxLength={30}
              autoComplete="off"
              disabled={draft.clear.identity}
              onChange={(ev) => onChange({ ...draft, identity: ev.target.value })}
            />
            {employee.hasIdentityNumber && (
              <ClearStoredCheckbox
                checked={draft.clear.identity}
                label={t('clearStored')}
                onChange={(checked) => onChange({ ...draft, clear: { ...draft.clear, identity: checked } })}
              />
            )}
          </div>
        </>
      )}
      <div className="space-y-1">
        <Label htmlFor="hr-edit-account">{t('accountNumber')}</Label>
        <Input
          id="hr-edit-account"
          value={draft.account}
          maxLength={34}
          autoComplete="off"
          disabled={draft.clear.account}
          onChange={(ev) => onChange({ ...draft, account: ev.target.value })}
        />
        {employee.hasAccountNumber && (
          <ClearStoredCheckbox
            checked={draft.clear.account}
            label={t('clearStored')}
            onChange={(checked) => onChange({ ...draft, clear: { ...draft.clear, account: checked } })}
          />
        )}
      </div>
      <div className="space-y-1">
        <Label htmlFor="hr-edit-bank">{t('bankName')}</Label>
        <BankSelect
          id="hr-edit-bank"
          value={draft.bank}
          disabled={draft.clear.bank}
          onChange={(code) => onChange({ ...draft, bank: code })}
        />
        {employee.bankCode !== null && (
          <ClearStoredCheckbox
            checked={draft.clear.bank}
            label={t('clearStored')}
            onChange={(checked) => onChange({ ...draft, clear: { ...draft.clear, bank: checked } })}
          />
        )}
      </div>
      <div className="space-y-1">
        <Label htmlFor="hr-edit-birth">{t('birthDate')}</Label>
        <DateInput
          id="hr-edit-birth"
          min="1900-01-01"
          max={vietnamToday()}
          value={draft.birth}
          disabled={draft.clear.birth}
          onChange={(v) => onChange({ ...draft, birth: v })}
          data-testid="hr-edit-birth"
        />
        {employee.birthDate !== null && (
          <ClearStoredCheckbox
            checked={draft.clear.birth}
            label={t('clearStored')}
            onChange={(checked) => onChange({ ...draft, clear: { ...draft.clear, birth: checked } })}
            testId="hr-edit-birth-clear"
          />
        )}
      </div>
      <div className="space-y-1">
        <Label htmlFor="hr-edit-tax">{t('taxCode')}</Label>
        <Input
          {...fieldControl('hr-edit-tax', { error: Boolean(fields.of('taxCode')) })}
          value={draft.tax}
          inputMode="numeric"
          maxLength={20}
          autoComplete="off"
          disabled={draft.clear.tax}
          onChange={(ev) => {
            onChange({ ...draft, tax: ev.target.value });
            fields.edit('taxCode');
          }}
          onBlur={(ev) => {
            if (!draft.clear.tax) fields.blur('taxCode', ev.target.value);
          }}
        />
        <FieldError id="hr-edit-tax">{fields.of('taxCode')}</FieldError>
        {employee.taxCode !== null && (
          <ClearStoredCheckbox
            checked={draft.clear.tax}
            label={t('clearStored')}
            onChange={(checked) => {
              onChange({ ...draft, clear: { ...draft.clear, tax: checked } });
              if (checked) fields.edit('taxCode');
            }}
            testId="hr-edit-tax-clear"
          />
        )}
      </div>
      <div className="space-y-1">
        <Label htmlFor="hr-edit-insurance">{t('insuranceNumber')}</Label>
        <Input
          {...fieldControl('hr-edit-insurance', { error: Boolean(fields.of('insuranceNumber')) })}
          value={draft.insurance}
          inputMode="numeric"
          maxLength={20}
          autoComplete="off"
          disabled={draft.clear.insurance}
          onChange={(ev) => {
            onChange({ ...draft, insurance: ev.target.value });
            fields.edit('insuranceNumber');
          }}
          onBlur={(ev) => {
            if (!draft.clear.insurance) fields.blur('insuranceNumber', ev.target.value);
          }}
        />
        <FieldError id="hr-edit-insurance">{fields.of('insuranceNumber')}</FieldError>
        {employee.insuranceNumber !== null && (
          <ClearStoredCheckbox
            checked={draft.clear.insurance}
            label={t('clearStored')}
            onChange={(checked) => {
              onChange({ ...draft, clear: { ...draft.clear, insurance: checked } });
              if (checked) fields.edit('insuranceNumber');
            }}
            testId="hr-edit-insurance-clear"
          />
        )}
      </div>
      {!limited && (
        <>
          <div className="space-y-1">
            <Label htmlFor="hr-edit-is-foreign">{t('isForeignWorker')}</Label>
            <NativeSelect
              id="hr-edit-is-foreign"
              value={draft.isForeign}
              onChange={(ev) => onChange({ ...draft, isForeign: ev.target.value as EditEmployeeDraft['isForeign'] })}
              data-testid="hr-edit-is-foreign"
            >
              <NativeSelectOption value="">{t('departments.keepCurrent')}</NativeSelectOption>
              <NativeSelectOption value="true">{t('isForeignOptions.foreign')}</NativeSelectOption>
              <NativeSelectOption value="false">{t('isForeignOptions.domestic')}</NativeSelectOption>
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-edit-work-permit-exempt">{t('workPermitExempt')}</Label>
            <NativeSelect
              id="hr-edit-work-permit-exempt"
              value={draft.workPermitExempt}
              onChange={(ev) => onChange({ ...draft, workPermitExempt: ev.target.value as EditEmployeeDraft['workPermitExempt'] })}
              data-testid="hr-edit-work-permit-exempt"
            >
              <NativeSelectOption value="">{t('departments.keepCurrent')}</NativeSelectOption>
              <NativeSelectOption value="true">{t('workPermitExemptOptions.exempt')}</NativeSelectOption>
              <NativeSelectOption value="false">{t('workPermitExemptOptions.required')}</NativeSelectOption>
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-edit-work-permit-number">{t('workPermitNumber')}</Label>
            <Input
              {...fieldControl('hr-edit-work-permit-number', { error: Boolean(fields.of('workPermitNumber')) })}
              value={draft.workPermitNumber}
              maxLength={30}
              autoComplete="off"
              disabled={draft.clear.workPermitNumber}
              onChange={(ev) => {
                onChange({ ...draft, workPermitNumber: ev.target.value });
                fields.edit('workPermitNumber');
              }}
              onBlur={(ev) => {
                if (!draft.clear.workPermitNumber) fields.blur('workPermitNumber', ev.target.value);
              }}
              data-testid="hr-edit-work-permit-number"
            />
            <FieldError id="hr-edit-work-permit-number">{fields.of('workPermitNumber')}</FieldError>
            {employee.hasWorkPermitNumber && (
              <ClearStoredCheckbox
                checked={draft.clear.workPermitNumber}
                label={t('clearStored')}
                onChange={(checked) => {
                  onChange({ ...draft, clear: { ...draft.clear, workPermitNumber: checked } });
                  if (checked) fields.edit('workPermitNumber');
                }}
                testId="hr-edit-work-permit-number-clear"
              />
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-edit-work-permit-expires">{t('workPermitExpiresOn')}</Label>
            <DateInput
              id="hr-edit-work-permit-expires"
              value={draft.workPermitExpiresOn}
              disabled={draft.clear.workPermitExpiresOn}
              onChange={(v) => onChange({ ...draft, workPermitExpiresOn: v })}
              data-testid="hr-edit-work-permit-expires"
            />
            {employee.workPermitExpiresOn !== null && (
              <ClearStoredCheckbox
                checked={draft.clear.workPermitExpiresOn}
                label={t('clearStored')}
                onChange={(checked) => onChange({ ...draft, clear: { ...draft.clear, workPermitExpiresOn: checked } })}
                testId="hr-edit-work-permit-expires-clear"
              />
            )}
          </div>
        </>
      )}
      <p className="text-xs text-muted-foreground sm:col-span-2">{t('editHint')}</p>
      <div className="flex flex-wrap gap-2 sm:col-span-2">
        <Button type="submit" className={PHONE_TARGET} loading={pending} disabled={!hasChange} data-testid="hr-edit-save">
          {t('save')}
        </Button>
        <Button type="button" variant="ghost" className={PHONE_TARGET} onClick={onCancel} data-testid="hr-edit-cancel">
          {t('cancel')}
        </Button>
      </div>
    </form>
  );
}

export function AddForm({
  onClose,
  onSaved,
  departments,
  entities,
  inSheet = false,
  nameInputRef,
}: {
  onClose: () => void;
  onSaved?: (() => void) | undefined;
  departments?: readonly HrDepartmentView[] | undefined;
  entities?: readonly LegalEntity[] | undefined;
  inSheet?: boolean | undefined;
  nameInputRef?: Ref<HTMLInputElement> | undefined;
}) {
  const t = useTranslations('hrEmployees');
  const deptQuery = useQuery({
    ...orpc.hr.departments.list.queryOptions({ input: { includeArchived: false } }),
    ...ONCE,
    enabled: departments === undefined,
  });
  const entitiesQuery = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    ...ONCE,
    enabled: entities === undefined,
  });
  const entityList = entities ?? entitiesQuery.data ?? [];
  const defaultEntityId = entityList.find((x) => x.isDefault)?.id ?? entityList[0]?.id ?? '';
  const [legalEntityId, setLegalEntityId] = useState('');
  const targetEntityId = legalEntityId || defaultEntityId;
  const entityDepartments = filterDepartmentsForEntity(departments ?? deptQuery.data ?? [], targetEntityId || null);
  const [name, setName] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [payFunctionManual, setPayFunctionManual] = useState(false);
  const [address, setAddress] = useState('');
  const [identity, setIdentity] = useState('');
  const [account, setAccount] = useState('');
  const [bank, setBank] = useState('');
  const [birth, setBirth] = useState('');
  const [tax, setTax] = useState('');
  const [insurance, setInsurance] = useState('');
  const [isForeign, setIsForeign] = useState(false);
  const [workPermitExempt, setWorkPermitExempt] = useState(false);
  const [workPermitNumber, setWorkPermitNumber] = useState('');
  const [workPermitExpiresOn, setWorkPermitExpiresOn] = useState('');
  const [terms, setTerms] = useState(blankTerms);
  const contractErrors = previewContractCheck(terms).filter((item) => item.severity === 'error');
  const fields = useFieldErrors<'taxCode' | 'insuranceNumber' | 'workPermitNumber'>((field) => {
    if (field === 'taxCode') return idNumberOk(tax) ? null : t('taxCodeInvalid');
    if (field === 'insuranceNumber') return idNumberOk(insurance) ? null : t('insuranceNumberInvalid');
    return !isForeign || workPermitExempt || workPermitNumberOk(workPermitNumber) ? null : t('workPermitNumberInvalid');
  });
  const save = useMutation({
    mutationFn: () =>
      client.hr.payroll.employees.add({
        displayName: name.trim(),
        ...(targetEntityId ? { legalEntityId: targetEntityId } : {}),
        ...(departmentId ? { departmentId } : {}),
        ...(jobTitle.trim() ? { jobTitle: jobTitle.trim() } : {}),
        ...(address.trim() ? { address: address.trim() } : {}),
        ...(identity.trim() ? { identityNumber: identity.trim() } : {}),
        ...(account.trim() ? { accountNumber: account.trim() } : {}),
        ...(bank ? { bankCode: bank } : {}),
        ...(birth ? { birthDate: birth } : {}),
        ...(tax.trim() ? { taxCode: tax.trim() } : {}),
        ...(insurance.trim() ? { insuranceNumber: insurance.trim() } : {}),
        isForeign,
        workPermitExempt: isForeign ? workPermitExempt : false,
        ...(isForeign && !workPermitExempt && workPermitNumber.trim() ? { workPermitNumber: workPermitNumber.trim() } : {}),
        ...(isForeign && !workPermitExempt && workPermitExpiresOn ? { workPermitExpiresOn } : {}),
        employment: buildEmploymentPayload(terms),
      }),
    onSuccess: async () => {
      const createdName = name.trim();
      await refresh();
      toast(t('createdToast', { name: createdName }));
      if (onSaved) onSaved();
      else onClose();
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });
  const id = 'hr-add';
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (name.trim() === '' || !termsValid(terms) || contractErrors.length > 0 || save.isPending) return;
    if (!fields.checkAll(['taxCode', 'insuranceNumber', 'workPermitNumber']) || hasInvalidDate(event.currentTarget)) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    save.mutate();
  };
  const saveDisabled = name.trim() === '' || !termsValid(terms) || contractErrors.length > 0;
  const entitiesLoadError =
    entities === undefined && entitiesQuery.isError ? (
      <LoadError error={entitiesQuery.error} refetch={entitiesQuery.refetch} isFetching={entitiesQuery.isFetching} />
    ) : null;
  const formFields = (
    <>
      <div className={inSheet ? undefined : 'mt-3'}>
        <HrIdOcrAutofill
          mode="admin"
          onApplyDraft={(draft) => {
            if (draft.displayName) setName(draft.displayName);
            if (draft.address) setAddress(draft.address);
            if (draft.idNumber) setIdentity(draft.idNumber);
            if (draft.birthDate) setBirth(draft.birthDate);
            if (draft.socialInsuranceNo) setInsurance(draft.socialInsuranceNo);
          }}
        />
      </div>
      <div className={inSheet ? 'grid gap-3 sm:grid-cols-2' : 'mt-3 grid gap-3 sm:grid-cols-2'}>
        <div className="space-y-1">
          <Label htmlFor={`${id}-name`}>{t('name')}</Label>
          <Input
            {...(nameInputRef ? { ref: nameInputRef } : {})}
            id={`${id}-name`}
            autoFocus={inSheet}
            value={name}
            maxLength={200}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        {entityList.length > 1 && (
          <div className="space-y-1">
            <Label htmlFor={`${id}-legal-entity`}>{t('legalEntity')}</Label>
            <NativeSelect
              id={`${id}-legal-entity`}
              className="w-full max-w-full"
              value={targetEntityId}
              onChange={(e) => {
                setLegalEntityId(e.target.value);
                setDepartmentId('');
                setTerms((prev) => applyDepartmentDefaultPayFunction(prev, '', [], payFunctionManual));
              }}
              data-testid="hr-add-legal-entity"
            >
              {entityList.map((entity) => (
                <NativeSelectOption key={entity.id} value={entity.id}>
                  {entity.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor={`${id}-department`}>{t('departments.field')}</Label>
          <NativeSelect
            id={`${id}-department`}
            className="w-full max-w-full"
            value={departmentId}
            onChange={(e) => {
              const nextId = e.target.value;
              setDepartmentId(nextId);
              setTerms((prev) => applyDepartmentDefaultPayFunction(prev, nextId, entityDepartments, payFunctionManual));
            }}
            data-testid="hr-add-department"
          >
            <NativeSelectOption value="">{t('departments.unassigned')}</NativeSelectOption>
            {entityDepartments.map((d) => (
              <NativeSelectOption key={d.id} value={d.id}>
                {d.code ? `${d.name} (${d.code})` : d.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-job-title`}>{t('jobTitle')}</Label>
          <Input
            id={`${id}-job-title`}
            value={jobTitle}
            maxLength={HR_JOB_TITLE_MAX}
            onChange={(e) => setJobTitle(e.target.value)}
            data-testid="hr-add-job-title"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-address`}>{t('address')}</Label>
          <Input id={`${id}-address`} value={address} maxLength={500} onChange={(e) => setAddress(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-identity`}>{t('identityNumber')}</Label>
          <Input id={`${id}-identity`} value={identity} maxLength={30} autoComplete="off" onChange={(e) => setIdentity(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-account`}>{t('accountNumber')}</Label>
          <Input id={`${id}-account`} value={account} maxLength={34} autoComplete="off" onChange={(e) => setAccount(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-bank`}>{t('bankName')}</Label>
          <BankSelect id={`${id}-bank`} value={bank} onChange={setBank} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-birth`}>{t('birthDate')}</Label>
          <DateInput id={`${id}-birth`} min="1900-01-01" max={vietnamToday()} value={birth} onChange={(v) => setBirth(v)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-tax`}>{t('taxCode')}</Label>
          <Input
            {...fieldControl(`${id}-tax`, { error: Boolean(fields.of('taxCode')) })}
            value={tax}
            inputMode="numeric"
            maxLength={20}
            autoComplete="off"
            onChange={(e) => {
              setTax(e.target.value);
              fields.edit('taxCode');
            }}
            onBlur={(e) => fields.blur('taxCode', e.target.value)}
          />
          <FieldError id={`${id}-tax`}>{fields.of('taxCode')}</FieldError>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-insurance`}>{t('insuranceNumber')}</Label>
          <Input
            {...fieldControl(`${id}-insurance`, { error: Boolean(fields.of('insuranceNumber')) })}
            value={insurance}
            inputMode="numeric"
            maxLength={20}
            autoComplete="off"
            onChange={(e) => {
              setInsurance(e.target.value);
              fields.edit('insuranceNumber');
            }}
            onBlur={(e) => fields.blur('insuranceNumber', e.target.value)}
          />
          <FieldError id={`${id}-insurance`}>{fields.of('insuranceNumber')}</FieldError>
        </div>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm sm:col-span-2">
          <Checkbox
            checked={isForeign}
            onCheckedChange={(checked) => {
              const next = Boolean(checked);
              setIsForeign(next);
              if (!next) fields.edit('workPermitNumber');
            }}
            data-testid="hr-add-is-foreign"
          />
          {t('isForeignWorker')}
        </label>
        {isForeign && (
          <div className="grid gap-3 rounded-md bg-muted/30 p-3 sm:col-span-2 sm:grid-cols-2" data-testid="hr-add-foreign-section">
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm sm:col-span-2">
              <Checkbox
                checked={workPermitExempt}
                onCheckedChange={(checked) => {
                  setWorkPermitExempt(Boolean(checked));
                  fields.edit('workPermitNumber');
                }}
                data-testid="hr-add-work-permit-exempt"
              />
              {t('workPermitExempt')}
            </label>
            {!workPermitExempt && (
              <>
                <div className="space-y-1">
                  <Label htmlFor={`${id}-work-permit-number`}>{t('workPermitNumber')}</Label>
                  <Input
                    {...fieldControl(`${id}-work-permit-number`, { error: Boolean(fields.of('workPermitNumber')) })}
                    value={workPermitNumber}
                    maxLength={30}
                    autoComplete="off"
                    onChange={(e) => {
                      setWorkPermitNumber(e.target.value);
                      fields.edit('workPermitNumber');
                    }}
                    onBlur={(e) => fields.blur('workPermitNumber', e.target.value)}
                    data-testid="hr-add-work-permit-number"
                  />
                  <FieldError id={`${id}-work-permit-number`}>{fields.of('workPermitNumber')}</FieldError>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${id}-work-permit-expires`}>{t('workPermitExpiresOn')}</Label>
                  <DateInput
                    id={`${id}-work-permit-expires`}
                    value={workPermitExpiresOn}
                    onChange={(v) => setWorkPermitExpiresOn(v)}
                    data-testid="hr-add-work-permit-expires"
                  />
                </div>
              </>
            )}
          </div>
        )}
        <TermsFields
          id={id}
          value={terms}
          onChange={(patch) => {
            if (patch.payFunction !== undefined) setPayFunctionManual(true);
            setTerms((s) => ({ ...s, ...patch }));
          }}
        />
      </div>
      <p className={inSheet ? 'text-xs text-muted-foreground' : 'mt-2 text-xs text-muted-foreground'}>{t('sealedHint')}</p>
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </>
  );

  if (inSheet) {
    return (
      <>
        <SheetHeader>
          <SheetTitle>{t('newTitle')}</SheetTitle>
        </SheetHeader>
        <form id="hr-add-employee-form" noValidate onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <SheetBody className="space-y-4">
            {entitiesLoadError}
            {formFields}
          </SheetBody>
          <SheetFooter>
            <Button type="button" variant="ghost" onClick={onClose} data-testid="hr-employee-cancel">
              {t('cancel')}
            </Button>
            <Button type="submit" loading={save.isPending} disabled={saveDisabled} data-testid="hr-employee-save">
              {t('save')}
            </Button>
          </SheetFooter>
        </form>
      </>
    );
  }

  return (
    <Card className="mb-6 block p-4" aria-label={t('newTitle')} data-testid="hr-employee-form">
      <h2 className="text-base font-medium text-foreground">{t('newTitle')}</h2>
      {entitiesLoadError}
      <form noValidate onSubmit={submit}>
        {formFields}
        <div className="mt-4 flex flex-wrap gap-2">
          <Button type="submit" loading={save.isPending} disabled={saveDisabled} data-testid="hr-employee-save">
            {t('save')}
          </Button>
          <Button type="button" variant="ghost" onClick={onClose} data-testid="hr-employee-cancel">
            {t('cancel')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

export function Detail({
  employeeId,
  owner,
  onClose,
  departments,
  entities,
  members = [],
  orgName,
  orgTaxCode,
  orgAddress,
  onOpenRenewal,
  initialProbationOpen = false,
  initialOffboardingOpen = false,
  initialContractsOpen = false,
  focusHeadingTick = 0,
}: {
  employeeId: string;
  owner: boolean;
  onClose: () => void;
  departments?: readonly HrDepartmentView[];
  entities?: readonly LegalEntity[];
  members?: readonly OrgMemberOption[];
  orgName?: string | null;
  orgTaxCode?: string | null;
  orgAddress?: string | null;
  onOpenRenewal?: (employeeId: string, mode?: HrContractRenewalMode) => void;
  initialProbationOpen?: boolean;
  initialOffboardingOpen?: boolean;
  initialContractsOpen?: boolean;
  focusHeadingTick?: number;
}) {
  const t = useTranslations('hrEmployees');
  const f = useFormat();
  const signEnabled = useSignAppEnabled();
  // The opened numbers are not kept in the cache once the card closes (gcTime 0).
  const q = useQuery({ ...orpc.hr.payroll.employees.get.queryOptions({ input: { employeeId } }), ...ONCE, gcTime: 0 });
  const headingRef = useRef<HTMLHeadingElement>(null);
  const loadedEmployeeId = q.data?.id ?? null;
  useEffect(() => {
    if (focusHeadingTick === 0 || loadedEmployeeId !== employeeId) return;
    headingRef.current?.focus?.({ preventScroll: true });
  }, [focusHeadingTick, loadedEmployeeId, employeeId]);
  const employmentSourceIdChunks: string[][] = [];
  if (signEnabled && q.data && !q.data.erased) {
    const ids = q.data.employments.map((row) => row.id);
    for (let i = 0; i < ids.length; i += SIGN_BY_SOURCE_MAX) {
      employmentSourceIdChunks.push(ids.slice(i, i + SIGN_BY_SOURCE_MAX));
    }
  }
  const signEnvelopeQueries = useQueries({
    queries: employmentSourceIdChunks.map((sourceIds) => ({
      ...orpc.sign.envelope.by_source.queryOptions({ input: { sourceKind: 'hr_contract', sourceIds } }),
      enabled: signEnabled && sourceIds.length > 0,
      retry: false,
      refetchInterval: (query: { state: { data: { items: SignEnvelopeBySourceItem[] } | undefined } }) =>
        signEnabled ? signEnvelopePollMs(query.state.data?.items) : false,
    })),
  });
  const signEnvelopesPending = signEnvelopeQueries.some((sq) => sq.isPending);
  const signEnvelopesError = signEnvelopeQueries.some((sq) => sq.isError);
  const signEnvelopeByEmployment = new Map<string, SignEnvelopeBySourceItem>();
  for (const sq of signEnvelopeQueries) {
    for (const item of sq.data?.items ?? []) {
      signEnvelopeByEmployment.set(item.sourceId, item);
    }
  }
  const deptQuery = useQuery({
    ...orpc.hr.departments.list.queryOptions({ input: { includeArchived: false } }),
    ...ONCE,
    enabled: departments === undefined,
  });
  const activeDepartments = (departments ?? deptQuery.data ?? []).filter((d) => d.archivedAt === null);
  const [shown, setShown] = useState(false);
  const [terms, setTerms] = useState(blankTerms);
  const [dep, setDep] = useState<{
    name: string;
    relation: HrRelation;
    registeredOn: string;
    birthDate: string;
    identityNumber: string;
    taxCode: string;
  }>({ name: '', relation: 'child', registeredOn: vietnamToday(), birthDate: '', identityNumber: '', taxCode: '' });
  const [endedOn, setEndedOn] = useState(vietnamToday());
  const [assetOverrideNote, setAssetOverrideNote] = useState('');
  const [edit, setEdit] = useState<EditEmployeeDraft | null>(null);
  const [confirmErase, setConfirmErase] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [severanceOpen, setSeveranceOpen] = useState(false);
  const [probationOpen, setProbationOpen] = useState(initialProbationOpen);
  useEffect(() => {
    if (initialProbationOpen) setProbationOpen(true);
  }, [initialProbationOpen]);
  const [addendumOpen, setAddendumOpen] = useState(initialContractsOpen);
  useEffect(() => {
    if (initialContractsOpen) setAddendumOpen(true);
  }, [initialContractsOpen]);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [certificatesOpen, setCertificatesOpen] = useState(false);
  const [documentsOpen, setDocumentsOpen] = useState(false);
  const [recognitionDisciplineOpen, setRecognitionDisciplineOpen] = useState(false);
  const [appraisalOpen, setAppraisalOpen] = useState(false);
  const [offboardingOpen, setOffboardingOpen] = useState(initialOffboardingOpen);
  useEffect(() => {
    if (initialOffboardingOpen) setOffboardingOpen(true);
  }, [initialOffboardingOpen]);
  const [localRenewal, setLocalRenewal] = useState<{ employeeId: string; mode?: HrContractRenewalMode } | null>(null);
  const triggerRenewal = (targetId: string, mode?: HrContractRenewalMode) => {
    if (onOpenRenewal) {
      onOpenRenewal(targetId, mode);
    } else {
      setLocalRenewal(mode ? { employeeId: targetId, mode } : { employeeId: targetId });
    }
  };
  const t8 = useTranslations('hrStage8d.offboarding');
  const run = <V,>(fn: (v: V) => Promise<unknown>, toastMessage: string, after?: () => void) => ({
    mutationFn: fn,
    onSuccess: async () => {
      const invalidation = refresh();
      toast(toastMessage, 'success', { holdUntil: invalidation });
      await invalidation;
      after?.();
    },
    onError: (err: Error) => {
      if (!isStepUpRequired(err)) toast(errorMessage(err), 'error');
    },
  });
  const addTerms = useMutation(
    run(
      () => client.hr.payroll.employments.add({ employeeId, ...buildEmploymentPayload(terms) }),
      t('toast.termsAdded'),
      () => setTerms(blankTerms()),
    ),
  );
  const downloadContractPdf = useMutation({
    mutationFn: (termsId: string) => client.hr.employee.contractPdf({ employeeId, termsId }),
    onSuccess: (result) => {
      triggerContractPdfDownload(result);
      toast(t('toast.contractPdfDownloaded'));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });
  const contractErrors = previewContractCheck(terms).filter((item) => item.severity === 'error');
  const addDependent = useMutation(
    run(
      () =>
        client.hr.payroll.dependents.add({
          employeeId,
          displayName: dep.name.trim(),
          relation: dep.relation,
          registeredOn: dep.registeredOn,
          ...(dep.birthDate.trim() ? { birthDate: dep.birthDate.trim() } : {}),
          ...(dep.identityNumber.trim() ? { identityNumber: dep.identityNumber.trim() } : {}),
          ...(dep.taxCode.trim() ? { taxCode: dep.taxCode.trim() } : {}),
        }),
      t('toast.dependentAdded'),
      () => setDep((s) => ({ ...s, name: '', birthDate: '', identityNumber: '', taxCode: '' })),
    ),
  );
  const endDependent = useMutation(
    run(
      (dependentId: string) => client.hr.payroll.dependents.end({ dependentId, endedOn: vietnamToday() }),
      t('toast.dependentEnded'),
    ),
  );
  const endEmployee = useMutation(
    run(
      () =>
        client.hr.payroll.employees.end({
          employeeId,
          endedOn,
          ...(assetOverrideNote.trim() ? { assetOverrideNote: assetOverrideNote.trim() } : {}),
        }),
      t('toast.employeeEnded'),
      () => setAssetOverrideNote(''),
    ),
  );
  const assetsQ = useQuery({
    ...orpc.hr.assets.list.queryOptions({ input: { employeeId } }),
    ...ONCE,
    enabled: Boolean(q.data && q.data.endedOn === null),
    gcTime: 0,
  });
  const saveEdit = useMutation(
    run(
      (draft: EditEmployeeDraft) => client.hr.payroll.employees.edit(buildEditPayload(employeeId, draft)),
      t('toast.employeeUpdated'),
      () => setEdit(null),
    ),
  );
  const year = Number(vietnamToday().slice(0, 4));
  const authorize = useMutation(
    run(
      (authorized: boolean) => client.hr.payroll.employees.finalization({ employeeId, year, authorized }),
      t('toast.authorizationUpdated'),
    ),
  );
  const linkMember = useMutation(
    run(
      (userId: string | null) => client.hr.payroll.employees.linkMember({ employeeId, userId }),
      t('toast.memberLinkUpdated'),
    ),
  );
  const linkableMembers = members.filter((m) => m.role !== 'viewer');
  const erase = useMutation(
    run(
      () => client.hr.payroll.employees.erase({ employeeId }),
      t('toast.employeeErased'),
      () => setConfirmErase(false),
    ),
  );
  if (q.isPending) return <EmployeeDetailSkeleton />;
  if (q.error) return <LoadError error={q.error} refetch={q.refetch} isFetching={q.isFetching} />;
  const e = q.data;
  const active = e.status === 'active' && !e.erased;
  const none = <span className="text-muted-foreground">{t('none')}</span>;
  return (
    <Card className="mb-6 block p-4" data-testid="hr-employee-detail">
      <div className="flex items-center justify-between gap-2">
        <h2 ref={headingRef} tabIndex={-1} className="text-base font-medium text-foreground outline-none">
          {t('detailTitle', { name: e.displayName })}
        </h2>
        <Button variant="ghost" size="sm" className={PHONE_TARGET} onClick={onClose}>
          {t('close')}
        </Button>
      </div>
      {e.contractAlerts.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1" data-testid="hr-employee-alerts">
          <ContractAlertBadges alerts={e.contractAlerts} />
        </div>
      )}
      {e.erased ? (
        <p className="mt-2 text-sm text-muted-foreground" data-testid="hr-employee-erased">
          {t('erasedNote')}
        </p>
      ) : (
        <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-muted-foreground">{t('departments.field')}</dt>
            <dd data-testid="hr-employee-department">{e.departmentName ?? none}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('jobTitle')}</dt>
            <dd data-testid="hr-employee-job-title">{e.jobTitle ?? none}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('linkedMember')}</dt>
            <dd data-testid="hr-employee-linked-member">
              {active && linkableMembers.length > 0 ? (
                <div className="mt-1 space-y-1">
                  <NativeSelect
                    aria-label={t('linkedMember')}
                    className={PHONE_SELECT_TARGET}
                    value={e.linkedUserId ?? ''}
                    disabled={linkMember.isPending}
                    onChange={(ev) => linkMember.mutate(ev.target.value || null)}
                    data-testid="hr-employee-link-member"
                  >
                    <NativeSelectOption value="">{t('noLinkedMember')}</NativeSelectOption>
                    {e.linkedUserId && !linkableMembers.some((m) => m.userId === e.linkedUserId) && (
                      <NativeSelectOption value={e.linkedUserId} disabled>
                        {e.linkedMemberName ?? e.linkedUserId}
                      </NativeSelectOption>
                    )}
                    {linkableMembers.map((m) => (
                      <NativeSelectOption key={m.userId} value={m.userId}>
                        {memberOptionLabel(m)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <p className="text-xs text-muted-foreground">{t('linkedMemberHint')}</p>
                  {linkMember.error && <ErrorText>{errorMessage(linkMember.error)}</ErrorText>}
                </div>
              ) : (
                e.linkedMemberName ?? none
              )}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('address')}</dt>
            <dd>{e.address ?? none}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('identityNumber')}</dt>
            <dd data-testid="hr-employee-identity">{e.identityNumber === null ? none : shown ? e.identityNumber : '••••••••'}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('accountNumber')}</dt>
            <dd data-testid="hr-employee-account">{e.accountNumber === null ? none : shown ? e.accountNumber : '••••••••'}</dd>
            {(e.identityNumber !== null || e.accountNumber !== null || e.taxCode !== null || e.insuranceNumber !== null) && (
              <Button variant="ghost" size="sm" className="mt-1 max-md:min-h-11" aria-pressed={shown} onClick={() => setShown((v) => !v)} data-testid="hr-employee-reveal">
                {shown ? t('hideNumbers') : t('showNumbers')}
              </Button>
            )}
          </div>
          <div>
            <dt className="text-muted-foreground">{t('bankName')}</dt>
            <dd data-testid="hr-employee-bank">{e.bankCode === null ? none : (bankByCode(e.bankCode)?.shortName ?? e.bankCode)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('birthDate')}</dt>
            <dd data-testid="hr-employee-birth">{e.birthDate === null ? none : f.date(e.birthDate)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('taxCode')}</dt>
            <dd data-testid="hr-employee-tax">{e.taxCode === null ? none : shown ? e.taxCode : '••••••••'}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t('insuranceNumber')}</dt>
            <dd data-testid="hr-employee-insurance">{e.insuranceNumber === null ? none : shown ? e.insuranceNumber : '••••••••'}</dd>
          </div>
          {e.isForeign && (
            <div>
              <dt className="text-muted-foreground">{t('workPermitStatus')}</dt>
              <dd data-testid="hr-employee-work-permit">
                {e.workPermitExempt
                  ? t('workPermitExemptTag')
                  : [e.workPermitNumber, e.workPermitExpiresOn ? f.date(e.workPermitExpiresOn) : null].filter(Boolean).join(' - ') || none}
              </dd>
            </div>
          )}
          {e.endedOn && (
            <div>
              <dt className="text-muted-foreground">{t('endedOn')}</dt>
              <dd>{f.date(e.endedOn)}</dd>
            </div>
          )}
        </dl>
      )}

      {active && (
        <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-2 text-sm" data-testid="hr-employee-authorized">
          <Checkbox checked={e.finalizationAuthorizedYears.includes(year)} disabled={authorize.isPending} onCheckedChange={(checked) => authorize.mutate(Boolean(checked))} />
          {t('authorizedYear', { year: String(year) })}
        </label>
      )}
      {authorize.error && <ErrorText>{errorMessage(authorize.error)}</ErrorText>}

      {!e.erased && (
        <div className="mt-3">
          {edit === null ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setEdit(blankEditDraft())}
              data-testid="hr-employee-edit"
            >
              {t('edit')}
            </Button>
          ) : (
            <EditForm
              employee={e}
              departments={activeDepartments}
              draft={edit}
              onChange={setEdit}
              pending={saveEdit.isPending}
              onSubmit={() => saveEdit.mutate(edit)}
              onCancel={() => {
                saveEdit.reset();
                setEdit(null);
              }}
            />
          )}
          {saveEdit.error && <ErrorText>{errorMessage(saveEdit.error)}</ErrorText>}
        </div>
      )}

      <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">{t('termsTitle')}</h3>
        {active && e.employments.length > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            onClick={() =>
              triggerRenewal(
                e.id,
                e.current?.probationEndOn || e.contractAlerts.some((a) => a.code === 'probation_ending_soon')
                  ? 'probation_conversion'
                  : 'contract_renewal',
              )
            }
            data-testid="hr-detail-renew-contract"
          >
            {t('renewal.openBtn')}
          </Button>
        )}
      </div>
      {!e.erased && signEnabled && e.employments.some((row) => row.contractType !== 'none') ? (
        <HrContractNd337Notice signEnabled={signEnabled} />
      ) : null}
      <DataTable
        stacked
        head={
          e.erased
            ? [t('effectiveFrom'), t('contractType'), t('contractTermCol'), t('probationCol'), t('region'), t('baseWage')]
            : signEnabled
              ? [t('effectiveFrom'), t('contractType'), t('contractTermCol'), t('probationCol'), t('region'), t('baseWage'), t('sign.column'), '']
              : [t('effectiveFrom'), t('contractType'), t('contractTermCol'), t('probationCol'), t('region'), t('baseWage'), '']
        }
        numeric={[5]}
      >
        {e.employments.map((row) => {
          const employerEntity = entities?.find((ent) => ent.id === e.legalEntityId);
          const signEnvelope = signEnvelopesPending ? null : (signEnvelopeByEmployment.get(row.id) ?? null);
          const hasSignCellContent = signEnvelope !== null || (active && row.contractType !== 'none');
          return (
            <TableRow key={row.id} data-testid="hr-terms-row">
              <TableCell data-label={t('effectiveFrom')} className="tabular-nums">{f.date(row.effectiveFrom)}</TableCell>
              <TableCell data-label={t('contractType')}>{t(`contracts.${row.contractType}`)}</TableCell>
              <TableCell data-label={t('contractTermCol')}>{formatContractTermSummary(t, f, row)}</TableCell>
              <TableCell data-label={t('probationCol')}>{formatProbationSummary(t, f, row)}</TableCell>
              <TableCell data-label={t('region')}>{t('regionOption', { region: row.region })}</TableCell>
              <TableCell data-label={t('baseWage')} className={NUM}>
                {formatPaySummary(t, f, row)}
                {row.payBasis !== 'monthly' && (
                  <Badge className="ml-2" variant="secondary">
                    {t(`payBases.${row.payBasis}`)}
                  </Badge>
                )}
                {!row.taxResident && (
                  <Badge className="ml-2" variant="warning">
                    {t('taxResidencyOptions.non_resident')}
                  </Badge>
                )}
              </TableCell>
              {!e.erased && signEnabled && (
                <TableCell data-label={t('sign.column')} data-testid="hr-terms-sign-cell">
                  {hasSignCellContent ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <HrContractSignHandoff
                        source={{
                          employment: row,
                          employee: {
                            id: e.id,
                            displayName: e.displayName,
                            legalEntityId: e.legalEntityId,
                            departmentName: e.departmentName,
                            jobTitle: e.jobTitle,
                            address: e.address,
                            birthDate: e.birthDate,
                          },
                          employer: employerEntity
                            ? { name: employerEntity.name, taxCode: employerEntity.taxCode ?? orgTaxCode ?? null, address: orgAddress ?? null }
                            : orgName
                              ? { name: orgName, taxCode: orgTaxCode ?? null, address: orgAddress ?? null }
                              : null,
                        }}
                        canEdit={active}
                        signEnabled={signEnabled}
                        envelope={signEnvelope}
                        envelopeLoading={signEnvelopesPending || signEnvelopesError}
                      />
                    </div>
                  ) : null}
                </TableCell>
              )}
              {!e.erased && (
                <TableCell className="text-right">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={downloadContractPdf.isPending && downloadContractPdf.variables === row.id}
                    onClick={() => downloadContractPdf.mutate(row.id)}
                    data-testid="hr-terms-contract-pdf"
                  >
                    {t('downloadContractPdf')}
                  </Button>
                </TableCell>
              )}
            </TableRow>
          );
        })}
      </DataTable>
      {downloadContractPdf.error && (
        <div className="mt-2" role="alert" data-testid="hr-terms-contract-pdf-error">
          <ErrorText>{errorMessage(downloadContractPdf.error)}</ErrorText>
        </div>
      )}
      {active && (
        <div className="mt-3 grid gap-3 sm:grid-cols-4" data-date-block>
          <TermsFields id="hr-terms" value={terms} onChange={(patch) => setTerms((s) => ({ ...s, ...patch }))} />
          <div className="sm:col-span-4">
            <Button className={PHONE_TARGET} loading={addTerms.isPending} disabled={!termsValid(terms) || contractErrors.length > 0} onClick={(ev) => { if (!datesBlockSave(ev.currentTarget)) addTerms.mutate(); }} data-testid="hr-terms-add">
              {t('addTerms')}
            </Button>
            <span className="ml-2 text-xs text-muted-foreground">{t('termsHint')}</span>
          </div>
        </div>
      )}
      {addTerms.error && <ErrorText>{errorMessage(addTerms.error)}</ErrorText>}

      <h3 className="mt-5 text-sm font-medium text-foreground">{t('dependentsTitle')}</h3>
      {e.dependents.length === 0 ? (
        <p className="mt-1 text-sm text-muted-foreground">{t('dependentsEmpty')}</p>
      ) : (
        <DataTable stacked head={[t('name'), t('relation'), t('registeredOn'), '']}>
          {e.dependents.map((d) => {
            const ageStatus = d.relation === 'child' && d.endedOn === null ? childAge18Status(d.birthDate, vietnamToday()) : null;
            return (
              <TableRow key={d.id} data-testid="hr-dependent-row">
                <TableCell data-label={t('name')}>
                  <div className="space-y-0.5">
                    <span>{d.displayName}</span>
                    <div className="flex flex-wrap gap-1 text-xs">
                      {d.birthDate && <span className="text-muted-foreground tabular-nums">{f.date(d.birthDate)}</span>}
                      {d.hasIdentityNumber && <Badge variant="outline">{t('dependentQueue.hasIdBadge')}</Badge>}
                      {d.hasTaxCode && <Badge variant="outline">{t('dependentQueue.hasTaxBadge')}</Badge>}
                      {ageStatus === 'turned18' && <Badge variant="destructive">{t('dependentQueue.age18Ended')}</Badge>}
                      {ageStatus === 'turning18Soon' && <Badge variant="secondary">{t('dependentQueue.age18Soon')}</Badge>}
                    </div>
                  </div>
                </TableCell>
                <TableCell data-label={t('relation')}>{t(`relations.${d.relation}`)}</TableCell>
                <TableCell data-label={t('registeredOn')} className="tabular-nums">
                  {f.date(d.registeredOn)}
                  {d.endedOn && (
                    <Badge className="ml-2" variant="secondary">
                      {t('dependentEnded', { date: f.date(d.endedOn) })}
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  {active && d.endedOn === null && (
                    <Button variant="ghost" size="sm" className={PHONE_TARGET} loading={endDependent.isPending && endDependent.variables === d.id} onClick={() => endDependent.mutate(d.id)}>
                      {t('endDependent')}
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      )}
      {active && (
        <div className="mt-3 grid gap-3 sm:grid-cols-4" data-date-block>
          <div className="space-y-1">
            <Label htmlFor="hr-dep-name">{t('name')}</Label>
            <Input id="hr-dep-name" value={dep.name} maxLength={200} onChange={(ev) => setDep({ ...dep, name: ev.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dep-relation">{t('relation')}</Label>
            <NativeSelect id="hr-dep-relation" value={dep.relation} onChange={(ev) => setDep({ ...dep, relation: ev.target.value as HrRelation })}>
              {HR_RELATIONS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`relations.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dep-from">{t('registeredOn')}</Label>
            <DateInput id="hr-dep-from" value={dep.registeredOn} onChange={(v) => setDep({ ...dep, registeredOn: v })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dep-dob">{t('dependentQueue.birthDate')}</Label>
            <DateInput id="hr-dep-dob" value={dep.birthDate} onChange={(v) => setDep({ ...dep, birthDate: v })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dep-id">{t('dependentQueue.identityNumber')}</Label>
            <Input id="hr-dep-id" value={dep.identityNumber} maxLength={32} onChange={(ev) => setDep({ ...dep, identityNumber: ev.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-dep-tax">{t('dependentQueue.taxCode')}</Label>
            <Input id="hr-dep-tax" value={dep.taxCode} maxLength={32} onChange={(ev) => setDep({ ...dep, taxCode: ev.target.value })} />
          </div>
          <div className="flex items-end sm:col-span-2">
            <Button className={PHONE_TARGET} loading={addDependent.isPending} disabled={dep.name.trim() === ''} onClick={(ev) => { if (!datesBlockSave(ev.currentTarget)) addDependent.mutate(); }} data-testid="hr-dependent-add">
              {t('addDependent')}
            </Button>
          </div>
        </div>
      )}
      {(addDependent.error || endDependent.error) && <ErrorText>{errorMessage(addDependent.error ?? endDependent.error)}</ErrorText>}

      {!e.erased && (
        <div className="mt-5 space-y-4 border-t pt-4">
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" className={PHONE_TARGET} aria-pressed={leaveOpen} onClick={() => setLeaveOpen((v) => !v)} data-testid="hr-leave-toggle">
              {t('leave.toggle')}
            </Button>
            <Button variant="outline" size="sm" className={PHONE_TARGET} aria-pressed={severanceOpen} onClick={() => setSeveranceOpen((v) => !v)} data-testid="hr-severance-toggle">
              {t('severance.toggle')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              aria-pressed={probationOpen}
              onClick={() => setProbationOpen((v) => !v)}
              data-testid="hr-probation-toggle"
            >
              {t('probation.toggle')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              aria-pressed={addendumOpen}
              onClick={() => setAddendumOpen((v) => !v)}
              data-testid="hr-addendum-toggle"
            >
              {t('addendum.toggle')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              aria-pressed={timelineOpen}
              onClick={() => setTimelineOpen((v) => !v)}
              data-testid="hr-timeline-toggle"
            >
              {t('timeline.toggle')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              aria-pressed={assetsOpen}
              onClick={() => setAssetsOpen((v) => !v)}
              data-testid="hr-assets-toggle"
            >
              {t('assets.toggle')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              aria-pressed={certificatesOpen}
              onClick={() => setCertificatesOpen((v) => !v)}
              data-testid="hr-certificates-toggle"
            >
              {t('certificates.toggle')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              aria-pressed={documentsOpen}
              onClick={() => setDocumentsOpen((v) => !v)}
              data-testid="hr-documents-toggle"
            >
              {t('documents.toggle')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              aria-pressed={recognitionDisciplineOpen}
              onClick={() => setRecognitionDisciplineOpen((v) => !v)}
              data-testid="hr-recognition-discipline-toggle"
            >
              {t('recognitionDiscipline.toggle')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              aria-pressed={appraisalOpen}
              onClick={() => setAppraisalOpen((v) => !v)}
              data-testid="hr-appraisal-toggle"
            >
              {t('appraisal.toggle')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              aria-pressed={offboardingOpen}
              onClick={() => setOffboardingOpen((v) => !v)}
              data-testid="hr-offboarding-toggle"
            >
              {t8('toggle')}
            </Button>
          </div>
          {leaveOpen && <LeaveBalancePanel employeeId={e.id} />}
          {severanceOpen && <SeveranceCalculatorPanel employeeId={e.id} employeeEndedOn={e.endedOn} />}
          {probationOpen && (
            <HrProbationPanel
              employeeId={e.id}
              employments={e.employments}
              onConvertToOfficial={() => triggerRenewal(e.id, 'probation_conversion')}
            />
          )}
          {addendumOpen && (() => {
            const addendumEmployerEntity = entities?.find((ent) => ent.id === e.legalEntityId);
            return (
              <HrAddendumPanel
                employee={e}
                signEnabled={signEnabled}
                employer={
                  addendumEmployerEntity
                    ? { name: addendumEmployerEntity.name, taxCode: addendumEmployerEntity.taxCode ?? orgTaxCode ?? null, address: orgAddress ?? null }
                    : orgName
                      ? { name: orgName, taxCode: orgTaxCode ?? null, address: orgAddress ?? null }
                      : null
                }
              />
            );
          })()}
          {timelineOpen && <HrCareerTimelinePanel employeeId={e.id} />}
          {assetsOpen && <HrAssetsPanel employeeId={e.id} active={active} />}
          {certificatesOpen && <HrEmployeeCertificatesPanel employeeId={e.id} active={active} />}
          {documentsOpen && <HrEmployeeDocumentsPanel employeeId={e.id} active={active} />}
          {recognitionDisciplineOpen && (
            <HrEmployeeRecognitionDisciplinePanel employeeId={e.id} active={active} />
          )}
          {appraisalOpen && (
            <HrEmployeeAppraisalPanel employeeId={e.id} active={active} />
          )}
          {offboardingOpen && <HrOffboardingPanel employeeId={e.id} defaultEndedOn={e.endedOn} />}
        </div>
      )}

      {active && (
        <div className="mt-5 space-y-3 border-t pt-4">
          {assetsQ.isError && <LoadError error={assetsQ.error} refetch={assetsQ.refetch} isFetching={assetsQ.isFetching} />}
          {countUnreturnedAssets(assetsQ.data) > 0 && (
            <p className="text-xs font-medium text-warning" data-testid="hr-end-unreturned-warning">
              {t('endUnreturnedWarning', { count: f.number(countUnreturnedAssets(assetsQ.data)) })}
            </p>
          )}
          <div className="flex flex-wrap items-end gap-3" data-date-block>
            <div className="space-y-1">
              <Label htmlFor="hr-end-date">{t('endedOn')}</Label>
              <DateInput id="hr-end-date" inputClassName="max-md:min-h-11" value={endedOn} onChange={(v) => setEndedOn(v)} />
            </div>
            {(countUnreturnedAssets(assetsQ.data) > 0 || Boolean(endEmployee.error) || assetOverrideNote.length > 0) && (
              <div className="min-w-[220px] flex-1 space-y-1">
                <Label htmlFor="hr-end-asset-override">{t('endAssetOverrideLabel')}</Label>
                <Input
                  id="hr-end-asset-override"
                  className="max-md:min-h-11"
                  maxLength={500}
                  placeholder={t('endAssetOverridePlaceholder')}
                  value={assetOverrideNote}
                  onChange={(ev) => setAssetOverrideNote(ev.target.value)}
                  data-testid="hr-end-asset-override"
                />
              </div>
            )}
            <Button
              variant="outline"
              className="max-md:min-h-11"
              loading={endEmployee.isPending}
              onClick={(ev) => {
                if (!datesBlockSave(ev.currentTarget)) endEmployee.mutate();
              }}
              data-testid="hr-employee-end"
            >
              {t('endEmployee')}
            </Button>
          </div>
        </div>
      )}
      {endEmployee.error && <ErrorText>{errorMessage(endEmployee.error)}</ErrorText>}

      <HrRecordMinutesPanel employeeId={e.id} />

      {owner && e.status === 'ended' && !e.erased && (
        <div className="mt-5 border-t pt-4">
          <p className="text-xs text-muted-foreground">{t('eraseHint')}</p>
          {confirmErase ? (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button variant="destructive" className={PHONE_TARGET} loading={erase.isPending} onClick={() => erase.mutate()} data-testid="hr-employee-erase-confirm">
                {t('eraseConfirm')}
              </Button>
              <Button variant="ghost" className={PHONE_TARGET} onClick={() => setConfirmErase(false)}>
                {t('cancel')}
              </Button>
            </div>
          ) : (
            <Button className="mt-2 max-md:min-h-11" variant="outline" onClick={() => setConfirmErase(true)} data-testid="hr-employee-erase">
              {t('erase')}
            </Button>
          )}
          {erase.error &&
            (isStepUpRequired(erase.error) ? (
              // The erasure cannot be undone, so it asks for a fresh second factor; once verified, the same request is repeated.
              <div className="mt-3">
                <StepUpPrompt action={t('eraseConfirm')} onVerified={() => erase.mutate()} onCancel={() => erase.reset()} />
              </div>
            ) : (
              <ErrorText>{errorMessage(erase.error)}</ErrorText>
            ))}
        </div>
      )}
      {!onOpenRenewal && localRenewal !== null && (
        <HrContractRenewalDrawer
          open={true}
          employeeId={localRenewal.employeeId}
          {...(localRenewal.mode ? { initialMode: localRenewal.mode } : {})}
          signEnabled={signEnabled}
          {...(entities ? { entities } : {})}
          orgName={orgName ?? null}
          orgTaxCode={orgTaxCode ?? null}
          orgAddress={orgAddress ?? null}
          onClose={() => setLocalRenewal(null)}
        />
      )}
    </Card>
  );
}

export function LeaveApprovalQueue() {
  const t = useTranslations('hrEmployees');
  const tm = useTranslations('hrMy');
  const f = useFormat();
  const mountedRef = useMountedRef();
  const [statusFilter, setStatusFilter] = useState<HrLeaveRequestStatus | ''>('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const listRef = useRef<HTMLDivElement>(null);

  const leaveListOptions = orpc.hr.leaveRequests.list.queryOptions({
    input: {
      limit: 100,
      ...(statusFilter ? { status: statusFilter } : {}),
    },
  });

  const q = useQuery({
    ...leaveListOptions,
    ...ONCE,
  });

  const restoreLeaveNote = (requestId: string, note: string) => {
    setNotes((cur) => ({ ...cur, [requestId]: note }));
  };

  const clearLeaveNote = (requestId: string) => {
    setNotes((cur) => {
      if (!(requestId in cur)) return cur;
      const next = { ...cur };
      delete next[requestId];
      return next;
    });
  };

  const approveL1 = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.leaveRequests.approveL1({ requestId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrLeaveRequestView>({
        itemId: vars.requestId,
        cancelPrefixKey: orpc.hr.leaveRequests.list.key(),
        queryKey: leaveListOptions.queryKey,
        statusFilter,
        nextStatus: 'pending_final',
        previousNote: notes[vars.requestId],
        clearNote: () => clearLeaveNote(vars.requestId),
        updateRow: (row) => ({
          ...row,
          status: 'pending_final',
          l1ActedAt: vietnamToday(),
          ...(vars.note ? { decisionNote: vars.note } : {}),
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreLeaveNote,
        formatRollbackToast: (message) => t('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      toast(t('toast.leaveL1Approved'));
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refresh();
    },
  });
  const approveFinal = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.leaveRequests.approveFinal({ requestId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrLeaveRequestView>({
        itemId: vars.requestId,
        cancelPrefixKey: orpc.hr.leaveRequests.list.key(),
        queryKey: leaveListOptions.queryKey,
        statusFilter,
        nextStatus: 'approved',
        previousNote: notes[vars.requestId],
        clearNote: () => clearLeaveNote(vars.requestId),
        updateRow: (row) => ({
          ...row,
          status: 'approved',
          finalActedAt: vietnamToday(),
          ...(vars.note ? { decisionNote: vars.note } : {}),
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreLeaveNote,
        formatRollbackToast: (message) => t('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      toast(t('toast.leaveApproved'));
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refresh();
    },
  });
  const reject = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.leaveRequests.reject({ requestId, ...(note ? { note } : {}) }),
    onMutate: (vars) =>
      prepareOptimisticQueueMutation<HrLeaveRequestView>({
        itemId: vars.requestId,
        cancelPrefixKey: orpc.hr.leaveRequests.list.key(),
        queryKey: leaveListOptions.queryKey,
        statusFilter,
        nextStatus: 'rejected',
        previousNote: notes[vars.requestId],
        clearNote: () => clearLeaveNote(vars.requestId),
        updateRow: (row) => ({
          ...row,
          status: 'rejected',
          finalActedAt: vietnamToday(),
          ...(vars.note ? { decisionNote: vars.note } : {}),
        }),
      }),
    onError: (err, _vars, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        restoreNote: restoreLeaveNote,
        formatRollbackToast: (message) => t('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      toast(t('toast.leaveRejected'));
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (!isSameOrgContext(context)) return;
      await refresh();
    },
  });

  const rows: readonly HrLeaveRequestView[] = q.data ?? [];
  const peek = useListPeekNav({
    items: rows,
    getId: (row) => row.id,
    containerRef: listRef,
    resetKey: statusFilter,
  });
  const activeRow = peek.activeItem;

  useEffect(() => {
    if (!approveL1.isPending) approveL1.reset?.();
    if (!approveFinal.isPending) approveFinal.reset?.();
    if (!reject.isPending) reject.reset?.();
  }, [activeRow?.id]);

  return (
    <Card className="mt-6 block space-y-3 p-4" data-testid="hr-leave-queue">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('leaveQueue.title')}</h2>
          <p className="text-xs text-muted-foreground">{t('leaveQueue.subtitle')}</p>
        </div>
        <NativeSelect
          aria-label={t('leaveQueue.filterLabel')}
          className={PHONE_SELECT_TARGET}
          value={statusFilter}
          onChange={(ev) => {
            const next = (ev.target.value || '') as HrLeaveRequestStatus | '';
            startTransition(() => setStatusFilter(next));
          }}
          data-testid="hr-leave-queue-filter"
        >
          <NativeSelectOption value="">{t('leaveQueue.filterAll')}</NativeSelectOption>
          {HR_LEAVE_REQUEST_STATUSES.map((s) => (
            <NativeSelectOption key={s} value={s}>
              {tm(`leave.statuses.${s}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {approveL1.error && <ErrorText>{errorMessage(approveL1.error)}</ErrorText>}
      {approveFinal.error && <ErrorText>{errorMessage(approveFinal.error)}</ErrorText>}
      {reject.error && <ErrorText>{errorMessage(reject.error)}</ErrorText>}
      {q.isPending ? (
        <QueueCardsSkeleton rows={2} testId="hr-leave-queue-skeleton" />
      ) : q.error ? (
        <ErrorText>{errorMessage(q.error)}</ErrorText>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-leave-queue-empty">
          {t('leaveQueue.empty')}
        </p>
      ) : (
        <div ref={listRef} className="divide-y divide-border overflow-hidden rounded-md bg-muted/30">
          {rows.map((r) => {
            const note = notes[r.id]?.trim() || undefined;
            const pending = r.status === 'pending_l1' || r.status === 'pending_final';
            const selected = peek.selectedId === r.id;
            return (
              <div
                key={r.id}
                data-peek-row={r.id}
                data-selected={selected ? 'true' : undefined}
                onClick={(event) => peek.onRowClick(r.id, event)}
                className={cn(
                  'cursor-pointer space-y-2 p-3 text-sm transition-colors',
                  selected ? 'bg-primary/10 ring-1 ring-inset ring-primary/40' : 'hover:bg-muted/50',
                )}
                data-testid="hr-leave-queue-row"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{r.employeeName}</span>
                    {r.departmentName && <Badge variant="outline">{r.departmentName}</Badge>}
                    <span>{tm('leave.dates', { start: f.date(r.startOn), end: f.date(r.endOn), days: r.days })}</span>
                    <Badge variant="outline">{tm(`leave.kinds.${r.kind}`)}</Badge>
                    <Badge variant="secondary">{tm(`leave.statuses.${r.status}`)}</Badge>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className={PHONE_TARGET}
                    data-peek-trigger={r.id}
                    data-testid="hr-leave-queue-peek-btn"
                    aria-label={t('peek.inspectOf', { name: r.employeeName })}
                    onClick={() => peek.openPeek(r.id)}
                  >
                    {t('peek.inspect')}
                  </Button>
                </div>
                {(r.hospitalDischargeOn || r.bhxhCertificateNo) && (
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {[
                      r.hospitalDischargeOn ? tm('leave.hospitalDischargeMeta', { date: f.date(r.hospitalDischargeOn) }) : null,
                      r.bhxhCertificateNo ? tm('leave.bhxhCertificateMeta', { code: r.bhxhCertificateNo }) : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                )}
                {r.reason && <p className="text-xs text-muted-foreground">{r.reason}</p>}
                <HrTeammateOverlapAlert overlaps={r.teammateOverlaps} />
                {(r.l1ApproverName || r.finalActedByName || r.decisionNote) && (
                  <p className="text-xs text-muted-foreground">
                    {[
                      r.l1ApproverName ? t('leaveQueue.l1Trail', { name: r.l1ApproverName }) : null,
                      r.finalActedByName ? t('leaveQueue.finalTrail', { name: r.finalActedByName }) : null,
                      r.decisionNote ?? null,
                    ]
                      .filter(Boolean)
                      .join(' - ')}
                  </p>
                )}
                {pending && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className="min-w-48 flex-1 max-md:min-h-11"
                      aria-label={t('leaveQueue.notePlaceholder')}
                      placeholder={t('leaveQueue.notePlaceholder')}
                      value={notes[r.id] ?? ''}
                      onChange={(ev) => setNotes((cur) => ({ ...cur, [r.id]: ev.target.value }))}
                      data-testid="hr-leave-queue-note"
                    />
                    {r.status === 'pending_l1' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={approveL1.isPending && approveL1.variables?.requestId === r.id}
                        disabled={approveL1.isPending || approveFinal.isPending || reject.isPending}
                        onClick={() => approveL1.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                        data-testid="hr-leave-queue-approve-l1"
                      >
                        {t('leaveQueue.approveL1')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={approveFinal.isPending && approveFinal.variables?.requestId === r.id}
                      disabled={approveL1.isPending || approveFinal.isPending || reject.isPending}
                      onClick={() => approveFinal.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-leave-queue-approve-final"
                    >
                      {t('leaveQueue.approveFinal')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={reject.isPending && reject.variables?.requestId === r.id}
                      disabled={approveL1.isPending || approveFinal.isPending || reject.isPending}
                      onClick={() => reject.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-leave-queue-reject"
                    >
                      {t('leaveQueue.reject')}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {activeRow ? (() => {
        const pending = activeRow.status === 'pending_l1' || activeRow.status === 'pending_final';
        const note = notes[activeRow.id]?.trim() || undefined;
        const trail = [
          activeRow.l1ApproverName ? t('leaveQueue.l1Trail', { name: activeRow.l1ApproverName }) : null,
          activeRow.finalActedByName ? t('leaveQueue.finalTrail', { name: activeRow.finalActedByName }) : null,
        ]
          .filter(Boolean)
          .join(' - ');
        return (
          <HrApprovalPeekSheet
            peek={peek}
            testId="hr-leave-peek-sheet"
            title={activeRow.employeeName}
            description={tm('leave.dates', { start: f.date(activeRow.startOn), end: f.date(activeRow.endOn), days: activeRow.days })}
            badges={
              <>
                <Badge variant="outline">{tm(`leave.kinds.${activeRow.kind}`)}</Badge>
                <Badge variant="secondary">{tm(`leave.statuses.${activeRow.status}`)}</Badge>
              </>
            }
            fields={[
              { label: t('peek.employee'), value: activeRow.employeeName },
              ...(activeRow.departmentName ? [{ label: t('peek.department'), value: activeRow.departmentName }] : []),
              { label: t('peek.status'), value: tm(`leave.statuses.${activeRow.status}`) },
              {
                label: tm('leave.kind'),
                value: `${tm(`leave.kinds.${activeRow.kind}`)} · ${tm('leave.dates', {
                  start: f.date(activeRow.startOn),
                  end: f.date(activeRow.endOn),
                  days: activeRow.days,
                })}`,
              },
              ...(activeRow.hospitalDischargeOn
                ? [{ label: tm('leave.hospitalDischargeOn'), value: f.date(activeRow.hospitalDischargeOn) }]
                : []),
              ...(activeRow.bhxhCertificateNo
                ? [{ label: tm('leave.bhxhCertificateNo'), value: activeRow.bhxhCertificateNo }]
                : []),
              ...(activeRow.reason ? [{ label: t('peek.reason'), value: activeRow.reason, span2: true }] : []),
              ...(activeRow.teammateOverlaps?.length
                ? [
                    {
                      label: t('overlapWarning', { count: String(activeRow.teammateOverlaps.length) }),
                      value: activeRow.teammateOverlaps.map((o) => `${o.employeeName} (${o.startOn} - ${o.endOn})`).join(', '),
                      span2: true,
                    },
                  ]
                : []),
              ...(trail ? [{ label: t('peek.details'), value: trail, span2: true }] : []),
              ...(activeRow.decisionNote ? [{ label: t('peek.decisionNote'), value: activeRow.decisionNote, span2: true }] : []),
            ]}
            noteSection={
              pending
                ? {
                    id: `hr-leave-peek-note-${activeRow.id}`,
                    value: notes[activeRow.id] ?? '',
                    placeholder: t('leaveQueue.notePlaceholder'),
                    onChange: (next) => setNotes((cur) => ({ ...cur, [activeRow.id]: next })),
                    testId: 'hr-leave-peek-note',
                  }
                : null
            }
            errorMessage={
              approveL1.error || approveFinal.error || reject.error
                ? errorMessage(approveL1.error ?? approveFinal.error ?? reject.error)
                : null
            }
            actions={
              pending
                ? [
                    ...(activeRow.status === 'pending_l1'
                      ? [
                          {
                            label: t('leaveQueue.approveL1'),
                            variant: 'outline' as const,
                            disabled: approveL1.isPending || approveFinal.isPending || reject.isPending,
                            loading: approveL1.isPending && approveL1.variables?.requestId === activeRow.id,
                            onClick: () => approveL1.mutate({ requestId: activeRow.id, ...(note ? { note } : {}) }),
                            testId: 'hr-leave-peek-approve-l1',
                          },
                        ]
                      : []),
                    {
                      label: t('leaveQueue.reject'),
                      variant: 'outline',
                      disabled: approveL1.isPending || approveFinal.isPending || reject.isPending,
                      loading: reject.isPending && reject.variables?.requestId === activeRow.id,
                      onClick: () => reject.mutate({ requestId: activeRow.id, ...(note ? { note } : {}) }),
                      testId: 'hr-leave-peek-reject',
                    },
                    {
                      label: t('leaveQueue.approveFinal'),
                      variant: 'default',
                      disabled: approveL1.isPending || approveFinal.isPending || reject.isPending,
                      loading: approveFinal.isPending && approveFinal.variables?.requestId === activeRow.id,
                      onClick: () => approveFinal.mutate({ requestId: activeRow.id, ...(note ? { note } : {}) }),
                      testId: 'hr-leave-peek-approve-final',
                    },
                  ]
                : []
            }
          />
        );
      })() : null}
    </Card>
  );
}

type HrEmployeesFocus = '' | 'probation' | 'expiring';

function readInitialFocus(): HrEmployeesFocus {
  if (typeof window === 'undefined' || typeof window.location?.search !== 'string') return '';
  const focus = new URLSearchParams(window.location.search).get('focus');
  return focus === 'probation' || focus === 'expiring' ? focus : '';
}

function readInitialEmployeeTarget(): {
  employeeId: string | null;
  openProbation: boolean;
  openOffboarding: boolean;
  openContracts: boolean;
} {
  if (typeof window === 'undefined' || typeof window.location?.search !== 'string') {
    return { employeeId: null, openProbation: false, openOffboarding: false, openContracts: false };
  }
  const params = new URLSearchParams(window.location.search);
  const employeeId = params.get('employeeId');
  const tab = params.get('tab');
  return {
    employeeId: employeeId && /^[0-9a-f-]{36}$/i.test(employeeId) ? employeeId : null,
    openProbation: tab === 'probation',
    openOffboarding: tab === 'offboarding',
    openContracts: tab === 'contracts',
  };
}

function hasRenewalAlert(row: Pick<HrEmployeeSummary, 'status' | 'current' | 'contractAlerts'>): boolean {
  if (row.status !== 'active' || row.current === null) return false;
  return row.contractAlerts.some(
    (a) =>
      a.code === 'probation_ending_soon' ||
      a.code === 'must_convert_to_indefinite' ||
      (row.current?.contractType === 'fixed_term' &&
        (a.code === 'contract_expiring_soon' || a.code === 'contract_expired')),
  );
}

function matchesFocusFilter(row: HrEmployeeSummary, focus: HrEmployeesFocus): boolean {
  if (focus === '') return true;
  if (row.status !== 'active' || row.current === null) return false;
  if (focus === 'probation') {
    const today = vietnamToday();
    const hasUpcoming = row.contractAlerts.some(
      (a) =>
        a.code === 'probation_ending_soon' &&
        a.daysRemaining !== null &&
        a.daysRemaining >= 0 &&
        a.daysRemaining <= 30,
    );
    const hasOverdue = row.current.probationEndOn !== null && row.current.probationEndOn < today;
    return hasUpcoming || hasOverdue;
  }
  if (row.current.contractType !== 'fixed_term') return false;
  return row.contractAlerts.some(
    (a) =>
      (a.code === 'contract_expiring_soon' &&
        a.daysRemaining !== null &&
        a.daysRemaining >= 0 &&
        a.daysRemaining <= 30) ||
      a.code === 'contract_expired',
  );
}

// Isolate offscreen layout/paint while clamping skipped intrinsic height so adjacent panels never overlap (#9371).
function BelowFoldSection({
  minHeightPx,
  children,
}: {
  minHeightPx: number;
  children: ReactNode;
}) {
  return (
    <div
      className="ludy-cv-auto overflow-hidden [&>[data-slot=card]]:my-0 [&>[data-slot=card]]:h-full"
      style={{ containIntrinsicSize: `auto ${minHeightPx}px` }}
    >
      {children}
    </div>
  );
}

export type HrEmployeesTab = 'directory' | 'records' | 'approvals' | 'settings';

export function HrEmployeesPage({ initialTab = 'directory' }: { initialTab?: HrEmployeesTab } = {}) {
  const t = useTranslations('hrEmployees');
  const tc = useTranslations('common');
  const f = useFormat();
  const signEnabled = useSignAppEnabled();
  const [activeTab, setActiveTab] = useState<HrEmployeesTab>(initialTab);
  const org = useQuery(orpc.org.get.queryOptions());
  const owner = org.data?.role === 'owner';
  const manager = owner || org.data?.role === 'admin';
  const members: readonly OrgMemberOption[] = org.data?.members ?? [];
  const [showEnded, setShowEnded] = useState(false);
  const [showArchivedDepartments, setShowArchivedDepartments] = useState(false);
  const [departmentFilter, setDepartmentFilter] = useState('');
  const [focusFilter, setFocusFilter] = useState<HrEmployeesFocus>(readInitialFocus);
  const [renewalTarget, setRenewalTarget] = useState<{ employeeId: string; mode?: HrContractRenewalMode } | null>(null);
  const deptList = useQuery({
    ...orpc.hr.departments.list.queryOptions({ input: { includeArchived: showArchivedDepartments } }),
    ...ONCE,
  });
  const departments: readonly HrDepartmentView[] = deptList.data ?? [];
  const activeDepartments = departments.filter((d) => d.archivedAt === null);
  const entitiesQuery = useQuery({ ...orpc.legalEntities.list.queryOptions(), ...ONCE, enabled: manager });
  const entities: readonly LegalEntity[] = entitiesQuery.data ?? [];
  const visibleDepartmentFilter = resolveVisibleDepartmentFilter(departmentFilter, departments, deptList.data !== undefined);
  const list = useQuery({
    ...orpc.hr.payroll.employees.list.queryOptions({
      input: {
        status: focusFilter ? 'active' : showEnded ? 'all' : 'active',
        ...(visibleDepartmentFilter ? { departmentId: visibleDepartmentFilter } : {}),
        ...(focusFilter ? { focus: focusFilter } : {}),
        limit: 200,
      },
    }),
    ...ONCE,
  });
  const [adding, setAdding] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const addNameRef = useRef<HTMLInputElement>(null);
  const detailContainerRef = useRef<HTMLDivElement>(null);
  const [detailFocusTick, setDetailFocusTick] = useState(0);
  const [open, setOpen] = useState<string | null>(() => readInitialEmployeeTarget().employeeId);
  const openEmployeeDetail = (empId: string) => {
    setOpen(empId);
    setDetailFocusTick((n) => n + 1);
  };
  useEffect(() => {
    if (!open || detailFocusTick === 0) return;
    const scroll = () => {
      detailContainerRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'start' });
    };
    if (typeof requestAnimationFrame === 'function') {
      const raf = requestAnimationFrame(scroll);
      return () => cancelAnimationFrame(raf);
    }
    scroll();
  }, [open, detailFocusTick]);
  const [probationOpenEmployeeId, setProbationOpenEmployeeId] = useState<string | null>(() => {
    const init = readInitialEmployeeTarget();
    return init.openProbation ? init.employeeId : null;
  });
  const [offboardingOpenEmployeeId, setOffboardingOpenEmployeeId] = useState<string | null>(() => {
    const init = readInitialEmployeeTarget();
    return init.openOffboarding ? init.employeeId : null;
  });
  const [contractsOpenEmployeeId, setContractsOpenEmployeeId] = useState<string | null>(() => {
    const init = readInitialEmployeeTarget();
    return init.openContracts ? init.employeeId : null;
  });
  const allRows: readonly HrEmployeeSummary[] = list.data ?? [];
  const rows = allRows.filter((row) => matchesFocusFilter(row, focusFilter));
  const lifecycleCount = allRows.filter((row) => hasRenewalAlert(row)).length;
  const expiringCount = allRows.filter((row) => matchesFocusFilter(row, 'expiring')).length;
  const openRenewal = (employeeId: string, mode?: HrContractRenewalMode) => {
    setRenewalTarget(mode ? { employeeId, mode } : { employeeId });
  };
  const activeEmployeeCount = allRows.filter((r) => r.status === 'active').length;
  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => {
                setBulkOpen(true);
              }}
              data-testid="hr-employee-bulk"
            >
              {t('bulkButton')}
            </Button>
            <Button
              className={PHONE_TARGET}
              onClick={() => {
                setAdding(true);
              }}
              data-testid="hr-employee-new"
            >
              {t('new')}
            </Button>
          </div>
        }
      />
      {org.isError && <LoadError error={org.error} refetch={org.refetch} isFetching={org.isFetching} />}
      {manager && (entitiesQuery.isError || entitiesQuery.error) && (
        <LoadError error={entitiesQuery.error} refetch={entitiesQuery.refetch} isFetching={entitiesQuery.isFetching} />
      )}

      <StatStrip columns={4} data-testid="hr-employees-stat-strip">
        <StatCard
          density="compact"
          label={t('title')}
          value={f.number(activeEmployeeCount)}
        />
        <StatCard
          density="compact"
          label={t('departments.title')}
          value={f.number(activeDepartments.length)}
        />
        <StatCard
          density="compact"
          label={t('renewal.filterExpiringBtn')}
          value={f.number(expiringCount)}
          active={activeTab === 'directory' && focusFilter === 'expiring'}
          onClick={() => {
            startTransition(() => {
              setActiveTab('directory');
              setFocusFilter((cur) => (cur === 'expiring' ? '' : 'expiring'));
            });
          }}
        />
        <StatCard
          density="compact"
          label={t('tabs.directory')}
          value={f.number(rows.length)}
          active={activeTab === 'directory' && focusFilter === '' && visibleDepartmentFilter === ''}
          onClick={() => {
            startTransition(() => {
              setActiveTab('directory');
              setFocusFilter('');
              setDepartmentFilter('');
            });
          }}
        />
      </StatStrip>

      <Tabs
        value={activeTab}
        onValueChange={(next) => startTransition(() => setActiveTab(next as HrEmployeesTab))}
        className="space-y-6"
        data-testid="hr-employees-tabs"
      >
        <TabsList variant="line" className="w-full justify-start overflow-x-auto border-b border-border pb-1 print:hidden" aria-label={t('tabs.label')}>
          <TabsTrigger value="directory" className="flex-none px-3 max-md:min-h-11" data-testid="hr-employees-tab-directory">
            {t('tabs.directory')}
          </TabsTrigger>
          {manager && (
            <TabsTrigger value="records" className="flex-none px-3 max-md:min-h-11" data-testid="hr-employees-tab-records">
              {t('tabs.records')}
            </TabsTrigger>
          )}
          {manager && (
            <TabsTrigger value="approvals" className="flex-none px-3 max-md:min-h-11" data-testid="hr-employees-tab-approvals">
              {t('tabs.approvals')}
            </TabsTrigger>
          )}
          <TabsTrigger value="settings" className="flex-none px-3 max-md:min-h-11" data-testid="hr-employees-tab-settings">
            {t('tabs.settings')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="directory" className="space-y-6">
          {open && (
            <div ref={detailContainerRef} className="scroll-mt-4" data-testid="hr-employee-detail-anchor">
              <Detail
                key={open}
                employeeId={open}
                owner={owner}
                departments={activeDepartments}
                entities={entities}
                members={members}
                orgName={org.data?.name ?? null}
                orgTaxCode={org.data?.taxCode ?? null}
                orgAddress={org.data?.address ?? null}
                onOpenRenewal={openRenewal}
                initialProbationOpen={probationOpenEmployeeId === open}
                initialOffboardingOpen={offboardingOpenEmployeeId === open}
                initialContractsOpen={contractsOpenEmployeeId === open}
                focusHeadingTick={detailFocusTick}
                onClose={() => {
                  setOpen(null);
                  setProbationOpenEmployeeId(null);
                  setOffboardingOpenEmployeeId(null);
                  setContractsOpenEmployeeId(null);
                }}
              />
            </div>
          )}
          {(focusFilter !== '' || lifecycleCount > 0) && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/30 px-3 py-2 text-xs"
              data-testid="hr-employees-focus-banner"
            >
              <span className="text-foreground">
                {focusFilter === 'probation'
                  ? t('renewal.focusProbationActive')
                  : focusFilter === 'expiring'
                    ? t('renewal.focusExpiringActive')
                    : t('renewal.lifecycleAlertBanner', { count: String(lifecycleCount) })}
              </span>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant={focusFilter === 'probation' ? 'default' : 'outline'}
                  className={PHONE_TARGET}
                  aria-pressed={focusFilter === 'probation'}
                  onClick={() => startTransition(() => setFocusFilter((cur) => (cur === 'probation' ? '' : 'probation')))}
                  data-testid="hr-employees-filter-probation"
                >
                  {t('renewal.filterProbationBtn')}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={focusFilter === 'expiring' ? 'default' : 'outline'}
                  className={PHONE_TARGET}
                  aria-pressed={focusFilter === 'expiring'}
                  onClick={() => startTransition(() => setFocusFilter((cur) => (cur === 'expiring' ? '' : 'expiring')))}
                  data-testid="hr-employees-filter-expiring"
                >
                  {t('renewal.filterExpiringBtn')}
                </Button>
                {focusFilter !== '' && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => startTransition(() => setFocusFilter(''))}
                    data-testid="hr-employees-filter-clear"
                  >
                    {t('renewal.filterClearBtn')}
                  </Button>
                )}
              </div>
            </div>
          )}
          <Card className="block gap-0 py-0 [&>div:last-child]:rounded-none [&>div:last-child]:border-0" data-testid="hr-employees-table-card">
            <FilterBar
              variant="embedded"
              data-testid="hr-employees-filter-bar"
              filters={
                <>
                  <div className="flex items-center gap-2">
                    <Label htmlFor="hr-emp-dept-filter" className="text-xs text-muted-foreground">
                      {t('departments.filterLabel')}
                    </Label>
                    <NativeSelect
                      id="hr-emp-dept-filter"
                      className={`max-w-full ${PHONE_SELECT_TARGET}`}
                      value={visibleDepartmentFilter}
                      onChange={(e) => {
                        const nextDept = e.target.value;
                        startTransition(() => setDepartmentFilter(nextDept));
                      }}
                      data-testid="hr-employee-dept-filter"
                    >
                      <NativeSelectOption value="">{t('departments.allDepartments')}</NativeSelectOption>
                      {departments.map((d) => (
                        <NativeSelectOption key={d.id} value={d.id}>
                          {formatDepartmentFilterOptionLabel(d, entities, t('departments.archivedBadge'))}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                  <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                    <Checkbox
                      checked={showEnded}
                      onCheckedChange={(checked) => setShowEnded(Boolean(checked))}
                    />
                    {t('showEnded')}
                  </label>
                </>
              }
              hasActiveFilters={visibleDepartmentFilter !== '' || focusFilter !== '' || showEnded}
              onClearAll={() => {
                setShowEnded(false);
                startTransition(() => {
                  setDepartmentFilter('');
                  setFocusFilter('');
                });
              }}
              clearLabel={t('renewal.filterClearBtn')}
            />
            {list.isPending ? (
              <div className="p-4">
                <HrDataTableSkeleton columns={6} rows={5} testId="hr-employees-list-skeleton" />
              </div>
            ) : list.error ? (
              <div className="p-4">
                <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />
              </div>
            ) : rows.length === 0 ? (
              <div className="p-4">
                <Empty
                  title={t('empty')}
                  hint={t('emptyHint')}
                  action={
                    <Button type="button" className={PHONE_TARGET} onClick={() => setAdding(true)} data-testid="hr-employee-empty-new">
                      {t('new')}
                    </Button>
                  }
                  compact
                />
              </div>
            ) : (
              <DataTable stacked head={[t('name'), t('departmentAndTitle'), t('contractType'), t('region'), t('baseWage'), '']} numeric={[4]}>
                {rows.map((r) => {
                  const deptLabel = [r.departmentName, r.jobTitle].filter(Boolean).join(' - ');
                  const showQuickRenew = hasRenewalAlert(r);
                  const quickMode: HrContractRenewalMode = r.contractAlerts.some((a) => a.code === 'probation_ending_soon')
                    ? 'probation_conversion'
                    : 'contract_renewal';
                  return (
                    <TableRow key={r.id} data-testid="hr-employee-row">
                      <TableCell data-label={t('name')}>
                        {r.displayName}
                        {r.status === 'ended' && (
                          <Badge className="ml-2" variant="secondary">
                            {t('ended')}
                          </Badge>
                        )}
                        <ContractAlertBadges alerts={r.contractAlerts} />
                      </TableCell>
                      <TableCell data-label={t('departmentAndTitle')} data-testid="hr-employee-dept-cell">
                        {deptLabel || '-'}
                      </TableCell>
                      <TableCell data-label={t('contractType')}>{r.current ? t(`contracts.${r.current.contractType}`) : '-'}</TableCell>
                      <TableCell data-label={t('region')}>{r.current ? t('regionOption', { region: r.current.region }) : '-'}</TableCell>
                      <TableCell data-label={t('baseWage')} className={NUM}>
                        {r.current ? <MoneyText>{formatPaySummary(t, f, r.current)}</MoneyText> : '-'}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1">
                          {showQuickRenew && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="max-md:min-h-11"
                              onClick={() => openRenewal(r.id, quickMode)}
                              data-testid="hr-employee-quick-renew"
                            >
                              {t('renewal.quickBtn')}
                            </Button>
                          )}
                          <Button variant="ghost" size="sm" className={`${PHONE_TARGET} max-md:min-w-11`} onClick={() => openEmployeeDetail(r.id)} data-testid="hr-employee-open">
                            {t('open')}
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            )}
          </Card>
          {manager && (
            <BelowFoldSection minHeightPx={560}>
              <HrActionFeedPanel
                entities={entities}
                onFocusSelect={(focus) => startTransition(() => setFocusFilter(focus))}
              />
            </BelowFoldSection>
          )}
          {manager && (
            <BelowFoldSection minHeightPx={480}>
              <HrProbationQueuePanel
                entities={entities}
                onReviewEmployee={(empId) => {
                  openEmployeeDetail(empId);
                  setProbationOpenEmployeeId(empId);
                }}
              />
            </BelowFoldSection>
          )}
          {manager && (
            <BelowFoldSection minHeightPx={480}>
              <HrContractLifecyclePanel
                entities={entities}
                onHandleEmployee={(empId) => {
                  openEmployeeDetail(empId);
                  setContractsOpenEmployeeId(empId);
                }}
              />
            </BelowFoldSection>
          )}
          {manager && (
            <BelowFoldSection minHeightPx={760}>
              <HrContractConversionHubPanel
                entities={entities}
                focus={focusFilter}
                onInspectEmployee={(empId) => {
                  openEmployeeDetail(empId);
                  setContractsOpenEmployeeId(empId);
                }}
              />
            </BelowFoldSection>
          )}
          {manager && (
            <BelowFoldSection minHeightPx={680}>
              <HrOffboardingPackCard
                orgSlug={org.data?.slug ?? ''}
                onSettled={() => refresh()}
              />
            </BelowFoldSection>
          )}
          {manager && (
            <BelowFoldSection minHeightPx={760}>
              <HrOffboardingHubPanel
                entities={entities}
                onInspectEmployee={(empId) => {
                  openEmployeeDetail(empId);
                  setOffboardingOpenEmployeeId(empId);
                }}
              />
            </BelowFoldSection>
          )}
          {manager && (
            <BelowFoldSection minHeightPx={520}>
              <HrTeamDirectoryWorkspace mode="manager" entities={entities} />
            </BelowFoldSection>
          )}
        </TabsContent>

        {manager && (
          <TabsContent value="records" className="space-y-6">
            <HrEmployeeDocumentsWorkspace employees={allRows} entities={entities} />
            <HrCertificatesWorkspace employees={allRows} entities={entities} />
            <HrAssetsLedgerPanel
              onOpenEmployee={(id) => {
                openEmployeeDetail(id);
                setActiveTab('directory');
              }}
            />
            <HrRecognitionDisciplineWorkspace employees={allRows} entities={entities} />
            <HrAppraisalCyclesPanel entities={entities} />
            <HrOkrPanel mode="manager" />
            <HrOneOnOnePanel mode="manager" />
          </TabsContent>
        )}

        {manager && (
          <TabsContent value="approvals" className="space-y-6">
            <LeaveApprovalQueue />
            <DependentRequestQueue />
            <HrOnboardingReviewQueue />
            <HrOvertimeReviewQueue />
            <HrStage6bApprovalQueues entities={entities} />
            <HrStage11cAdminQueues signEnabled={signEnabled} entities={entities} orgName={org.data?.name ?? null} />
          </TabsContent>
        )}

        <TabsContent value="settings" className="space-y-6">
          <DepartmentsSection
            departments={departments}
            entities={entities}
            members={members}
            showArchived={showArchivedDepartments}
            onShowArchivedChange={(next) => {
              setShowArchivedDepartments(next);
              if (!next && departmentFilter !== '' && !activeDepartments.some((d) => d.id === departmentFilter)) {
                setDepartmentFilter('');
              }
            }}
            loading={deptList.isPending}
            error={deptList.error}
          />
          {manager && <HrPulseAdminPanel departments={activeDepartments} />}
          {manager && <HrChatSettingsPanel canManage={true} />}
        </TabsContent>
      </Tabs>

      <Sheet open={adding} onOpenChange={setAdding}>
        <SheetContent
          side="right"
          className="sm:max-w-2xl"
          closeLabel={tc('close')}
          initialFocus={addNameRef}
          data-testid="hr-employee-form"
          aria-label={t('newTitle')}
        >
          {adding && (
            <AddForm
              inSheet
              nameInputRef={addNameRef}
              departments={activeDepartments}
              entities={entities}
              onClose={() => setAdding(false)}
              onSaved={() => {
                setAdding(false);
                setActiveTab('directory');
              }}
            />
          )}
        </SheetContent>
      </Sheet>

      <Sheet open={bulkOpen} onOpenChange={setBulkOpen}>
        <SheetContent
          side="right"
          className="sm:max-w-3xl"
          closeLabel={tc('close')}
          data-testid="hr-employee-bulk-modal"
          aria-label={t('bulk.title')}
        >
          {bulkOpen && (
            <HrEmployeeBulkModal
              inSheet
              entities={entities}
              onClose={() => setBulkOpen(false)}
              onImported={async () => {
                await refresh();
                setActiveTab('directory');
              }}
            />
          )}
        </SheetContent>
      </Sheet>

      {renewalTarget !== null && (
        <HrContractRenewalDrawer
          open={true}
          employeeId={renewalTarget.employeeId}
          {...(renewalTarget.mode ? { initialMode: renewalTarget.mode } : {})}
          signEnabled={signEnabled}
          entities={entities}
          orgName={org.data?.name ?? null}
          orgTaxCode={org.data?.taxCode ?? null}
          orgAddress={org.data?.address ?? null}
          onClose={() => setRenewalTarget(null)}
        />
      )}
    </PageCanvas>
  );
}
