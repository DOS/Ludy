// SPDX-License-Identifier: AGPL-3.0-only
// Linear-style right-side Employee Peek Drawer and extracted Detail view for /hr/employees (#9514).
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { startTransition, useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_CONTRACT_FORMS,
  HR_CONTRACT_TYPES,
  HR_GLOBAL_TAX_CODE_PATTERN,
  HR_JOB_TITLE_MAX,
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
  type HrPayBasis,
  type HrPayFunction,
  type HrPreboardingInviteCreated,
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
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { bankByCode, checkLaborContractTerms, deriveFixedTermEndDateIso, type LaborContractFinding } from '@ludy/l10n-vn';
import { BankSelect } from '../bank-select.tsx';
import { HrContractNd337Notice, HrContractSignHandoff } from '../hr-contract-sign-handoff.tsx';
import { HrContractRenewalDrawer } from '../hr-contract-renewal-drawer.tsx';
import { LeaveBalancePanel } from '../hr-leave-panel.tsx';
import { HrProbationPanel } from '../hr-probation-panel.tsx';
import { HrOffboardingPanel } from '../hr-stage8d-panels.tsx';
import { HrRecordMinutesPanel } from '../hr-record-minutes-panel.tsx';
import { SeveranceCalculatorPanel } from '../hr-severance-panel.tsx';
import { HrAddendumPanel, HrAssetsPanel, HrCareerTimelinePanel, countUnreturnedAssets } from '../hr-stage6c-panels.tsx';
import { HrEmployeeCertificatesPanel } from '../hr-certificates-panels.tsx';
import { HrEmployeeDocumentsPanel } from '../hr-employee-documents-panels.tsx';
import { HrEmployeeRecognitionDisciplinePanel } from '../hr-recognition-discipline-panels.tsx';
import { HrEmployeeAppraisalPanel } from '../hr-appraisal-panels.tsx';
import { childAge18Status } from '../hr-dependents-cards.tsx';
import { signEnvelopePollMs, useSignAppEnabled } from '../quote-sign-handoff.tsx';
import { StepUpPrompt } from '../two-factor.tsx';
import { DateInput, datesBlockSave, hasInvalidDate } from '../date-input.tsx';
import { HrEmployeeLifecycleTimelinePanel } from './hr-employee-lifecycle-timeline.tsx';
import { HrEmployeeSelfOnboardingPanel } from './hr-employee-self-onboarding-panel.tsx';
import { HrEmployeeJourneyPanel } from './hr-employee-journey-panel.tsx';
import { HrJobPayChangeDrawer } from './hr-job-pay-change-drawer.tsx';
import { EmployeeDetailSkeleton } from './hr-skeletons.tsx';
import { DataTable, ErrorText, fieldControl, FieldError, focusFirstInvalid, LoadError, PeekSheet, useFieldErrors } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import type { Locale } from '../../i18n/locale.ts';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import {
  normalizeHrCurrencyInput,
  normalizeHrRateInput,
  sanitizeHrMoneyInput,
  useHrCurrency,
} from '../../lib/hr-currency.ts';
import type { ListPeekNav } from '../../lib/list-peek-nav.ts';
import { scrollBehavior } from '../../lib/media.ts';
import { toast } from '../../lib/toast.ts';

export const refreshHrEmployees = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
// A sensitive read leaves an audit row each time: the screen reads once and again only after its own change.
export const HR_ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
export const HR_NUM_CELL = 'text-right font-sans tabular-nums whitespace-nowrap';
export const HR_PHONE_TARGET = 'max-md:min-h-11';
export const HR_PHONE_SELECT_TARGET = 'max-w-full max-md:min-h-11 [&_select]:max-md:min-h-11';

export const EMPLOYEE_PEEK_QUICK_TABS = ['all', 'timeline', 'profile', 'contracts', 'compensation', 'assets', 'leave'] as const;
export type EmployeePeekQuickTab = (typeof EMPLOYEE_PEEK_QUICK_TABS)[number];

export const globalTaxCodeOk = (v: string): boolean =>
  v.trim() === '' || HR_GLOBAL_TAX_CODE_PATTERN.test(v.trim());
export const globalBankCodeOk = (v: string): boolean => {
  const normalized = v.trim().toUpperCase();
  return normalized === '' || /^[A-Z0-9]{2,12}$/.test(normalized);
};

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
const wageOk = (v: string) => /^\d{1,16}(\.\d{1,4})?$/.test(v);
const positiveWageOk = (v: string) => wageOk(v) && /[1-9]/.test(v);
const parseTermsMoney = (raw: string, currency?: string, locale?: Locale): string => {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (currency && locale) return normalizeHrCurrencyInput(trimmed, currency, locale);
  return trimmed;
};
const parseTermsRate = (raw: string, locale?: Locale): string => {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (locale) return normalizeHrRateInput(trimmed, locale, 4);
  return trimmed;
};
export const scheduledHoursOk = (v: string) => v.trim() === '' || isValidScheduledHoursPerDay(v);
export function termsValid(terms: TermsState, currency?: string, locale?: Locale): boolean {
  const probationRaw = terms.probationWage.trim();
  if (probationRaw !== '' && !wageOk(parseTermsMoney(probationRaw, currency, locale))) {
    return false;
  }
  if (terms.payBasis === 'hourly') {
    return positiveWageOk(parseTermsRate(terms.hourlyRate, locale)) && scheduledHoursOk(terms.scheduledHoursPerDay);
  }
  if (terms.payBasis === 'piece_rate') {
    return positiveWageOk(parseTermsRate(terms.pieceRate, locale));
  }
  return wageOk(parseTermsMoney(terms.baseWage, currency, locale));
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

export function buildEmploymentPayload(
  terms: TermsState,
  currency?: string,
  locale?: Locale,
): HrEmploymentTerms {
  const termMonthsRaw = terms.termMonths.trim();
  const probationWageParsed = parseTermsMoney(terms.probationWage, currency, locale);
  const baseWageParsed = parseTermsMoney(terms.baseWage, currency, locale);
  const hourlyRateParsed = parseTermsRate(terms.hourlyRate, locale);
  const pieceRateParsed = parseTermsRate(terms.pieceRate, locale);
  const scheduledHoursRaw = terms.scheduledHoursPerDay.trim();
  return {
    effectiveFrom: terms.effectiveFrom,
    contractType: terms.contractType,
    region: terms.region,
    baseWage: terms.payBasis === 'monthly' ? baseWageParsed : '0',
    payFunction: terms.payFunction,
    payBasis: terms.payBasis,
    ...(terms.payBasis === 'hourly' && hourlyRateParsed !== '' ? { hourlyRate: hourlyRateParsed } : {}),
    ...(terms.payBasis === 'hourly' && scheduledHoursRaw !== '' ? { scheduledHoursPerDay: scheduledHoursRaw } : {}),
    ...(terms.payBasis === 'piece_rate' && pieceRateParsed !== '' ? { pieceRate: pieceRateParsed } : {}),
    taxResident: terms.taxResident,
    ...(terms.contractForm !== '' ? { contractForm: terms.contractForm } : {}),
    ...(termMonthsRaw !== '' ? { termMonths: Number(termMonthsRaw) } : {}),
    ...(terms.contractEndOn !== '' ? { contractEndOn: terms.contractEndOn } : {}),
    ...(terms.fixedTermSequence !== '' ? { fixedTermSequence: Number(terms.fixedTermSequence) } : {}),
    ...(terms.probationRoleTier !== '' ? { probationRoleTier: terms.probationRoleTier } : {}),
    ...(terms.probationEndOn !== '' ? { probationEndOn: terms.probationEndOn } : {}),
    ...(probationWageParsed !== '' ? { probationWage: probationWageParsed } : {}),
  };
}

function autoEndDateFor(terms: TermsState): string | null {
  if (terms.contractType !== 'fixed_term' || terms.contractEndOn !== '') return null;
  const raw = terms.termMonths.trim();
  if (!/^\d+$/.test(raw)) return null;
  return deriveFixedTermEndDateIso(terms.effectiveFrom, Number(raw));
}

export function previewContractCheck(
  terms: TermsState,
  currency?: string,
  locale?: Locale,
): LaborContractFinding[] {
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
      ? parseTermsRate(terms.hourlyRate, locale)
      : terms.payBasis === 'piece_rate'
        ? parseTermsRate(terms.pieceRate, locale)
        : parseTermsMoney(terms.baseWage, currency, locale);
  const probationWage = parseTermsMoney(terms.probationWage, currency, locale);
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
          wage: probationWage !== '' ? probationWage : null,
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

export function formatPaySummary(t: ReturnType<typeof useTranslations<'hrEmployees'>>, f: ReturnType<typeof useFormat>, row: HrEmploymentView): string {
  if (row.payBasis === 'hourly') {
    const base = t('hourlyRateUnit', { rate: f.money(row.hourlyRate ?? '0') });
    if (row.scheduledHoursPerDay !== null) {
      const hours = row.scheduledHoursPerDay.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
      return t('hourlyRateWithSchedule', { base, hours });
    }
    return base;
  }
  if (row.payBasis === 'piece_rate') return t('pieceRateUnit', { rate: f.money(row.pieceRate ?? '0') });
  return f.money(row.baseWage);
}

export function ContractAlertBadges({
  alerts,
  spaced = true,
}: {
  alerts: readonly HrContractAlert[];
  spaced?: boolean;
}) {
  const t = useTranslations('hrEmployees');
  const f = useFormat();
  if (alerts.length === 0) return null;
  return (
    <>
      {alerts.map((alert) => (
        <Badge
          key={`${alert.code}-${alert.targetDate ?? ''}`}
          className={spaced ? 'ml-2' : undefined}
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
  if (row.probationWage !== null) parts.push(f.money(row.probationWage));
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
  progressive = false,
  isGlobalOrg = false,
}: {
  id: string;
  value: TermsState;
  onChange: (patch: Partial<TermsState>) => void;
  defaultExpanded?: boolean;
  progressive?: boolean;
  isGlobalOrg?: boolean;
}) {
  const t = useTranslations('hrEmployees');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const currencyUnitLabel = locale === 'vi' && orgCurrency === 'VND' ? 'đ' : orgCurrency;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const findings = previewContractCheck(value, orgCurrency, locale);
  const errors = findings.filter((item) => item.severity === 'error');
  const warnings = findings.filter((item) => item.severity === 'warning');
  const derivedEnd = autoEndDateFor(value);
  const scheduledHoursInvalid =
    value.scheduledHoursPerDay.trim() !== '' && !scheduledHoursOk(value.scheduledHoursPerDay);

  const regionField = (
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
  );

  const payFunctionField = (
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
  );

  const payBasisField = (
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
  );

  const baseWageField = value.payBasis === 'monthly' ? (
    <div className="space-y-1">
      <Label htmlFor={`${id}-wage`}>{t('baseWage', { currency: currencyUnitLabel })}</Label>
      <Input id={`${id}-wage`} value={value.baseWage} inputMode="decimal" maxLength={24} onChange={(e) => onChange({ baseWage: sanitizeHrMoneyInput(e.target.value) })} />
    </div>
  ) : null;

  const hourlyFields = value.payBasis === 'hourly' ? (
    <>
      <div className="space-y-1">
        <Label htmlFor={`${id}-hourly-rate`}>{t('hourlyRate', { currency: currencyUnitLabel })}</Label>
        <Input
          id={`${id}-hourly-rate`}
          value={value.hourlyRate}
          inputMode="decimal"
          maxLength={24}
          className="max-md:min-h-11"
          onChange={(e) => onChange({ hourlyRate: sanitizeHrMoneyInput(e.target.value) })}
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
  ) : null;

  const pieceRateField = value.payBasis === 'piece_rate' ? (
    <div className="space-y-1">
      <Label htmlFor={`${id}-piece-rate`}>{t('pieceRate', { currency: currencyUnitLabel })}</Label>
      <Input
        id={`${id}-piece-rate`}
        value={value.pieceRate}
        inputMode="decimal"
        maxLength={24}
        onChange={(e) => onChange({ pieceRate: sanitizeHrMoneyInput(e.target.value) })}
        data-testid="hr-terms-piece-rate"
      />
    </div>
  ) : null;

  const taxResidentField = (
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
  );

  const contractDetailsSection = (
    <div className="sm:col-span-full space-y-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={HR_PHONE_TARGET}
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
            <Label htmlFor={`${id}-probation-wage`}>{t('probationWage', { currency: currencyUnitLabel })}</Label>
            <Input
              id={`${id}-probation-wage`}
              value={value.probationWage}
              inputMode="decimal"
              maxLength={24}
              onChange={(e) => onChange({ probationWage: sanitizeHrMoneyInput(e.target.value) })}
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
  );

  if (progressive) {
    const defaultsSummary = [
      ...(isGlobalOrg ? [] : [t('regionOption', { region: value.region })]),
      t(`payFunctions.${value.payFunction}`),
      t(`payBases.${value.payBasis}`),
      value.taxResident ? t('taxResidencyShort.resident') : t('taxResidencyShort.non_resident'),
    ].join(' · ');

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
        {baseWageField}
        {contractDetailsSection}
        <DisclosureCard
          title={t('payrollDefaultsTitle')}
          summary={defaultsSummary}
          keepMounted
          className="sm:col-span-full"
          data-testid="hr-add-payroll-defaults"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            {!isGlobalOrg && regionField}
            {payFunctionField}
            {payBasisField}
            {taxResidentField}
            {hourlyFields}
            {pieceRateField}
          </div>
        </DisclosureCard>
      </>
    );
  }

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
      {!isGlobalOrg && regionField}
      {payFunctionField}
      {payBasisField}
      {baseWageField}
      {hourlyFields}
      {pieceRateField}
      {taxResidentField}
      {contractDetailsSection}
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

export function memberOptionLabel(m: OrgMemberOption): string {
  return m.displayName ? `${m.displayName} (${m.email})` : m.email;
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
      draft.bank.trim() ||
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
  else if (draft.bank.trim()) payload.bankCode = draft.bank.trim().toUpperCase();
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
  isGlobalOrg = false,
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
  isGlobalOrg?: boolean | undefined;
}) {
  const t = useTranslations('hrEmployees');
  const limited = employee.status !== 'active';
  const fields = useFieldErrors<'taxCode' | 'bankCode' | 'insuranceNumber' | 'workPermitNumber'>((field) => {
    if (field === 'taxCode') {
      if (draft.clear.tax) return null;
      return (isGlobalOrg ? globalTaxCodeOk(draft.tax) : idNumberOk(draft.tax))
        ? null
        : isGlobalOrg
          ? t('taxCodeGlobalInvalid')
          : t('taxCodeInvalid');
    }
    if (field === 'bankCode') {
      if (!isGlobalOrg || draft.clear.bank) return null;
      return globalBankCodeOk(draft.bank) ? null : t('bankCodeGlobalInvalid');
    }
    if (field === 'insuranceNumber') return !draft.clear.insurance && !idNumberOk(draft.insurance) ? t('insuranceNumberInvalid') : null;
    return !draft.clear.workPermitNumber && !workPermitNumberOk(draft.workPermitNumber) ? t('workPermitNumberInvalid') : null;
  });
  const hasChange = hasEditEmployeeChanges(draft);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!hasChange || pending) return;
    if (!fields.checkAll(['taxCode', 'bankCode', 'insuranceNumber', 'workPermitNumber']) || hasInvalidDate(event.currentTarget)) {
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
            <Label htmlFor="hr-edit-identity">{isGlobalOrg ? t('globalIdentityNumber') : t('identityNumber')}</Label>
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
        <Label htmlFor="hr-edit-bank">{isGlobalOrg ? t('globalBankCode') : t('bankName')}</Label>
        {isGlobalOrg ? (
          <>
            <Input
              {...fieldControl('hr-edit-bank', { error: Boolean(fields.of('bankCode')) })}
              value={draft.bank}
              maxLength={12}
              autoComplete="off"
              disabled={draft.clear.bank}
              placeholder={employee.bankCode ?? undefined}
              onChange={(ev) => {
                onChange({ ...draft, bank: ev.target.value });
                fields.edit('bankCode');
              }}
              onBlur={(ev) => fields.blur('bankCode', ev.target.value)}
              data-testid="hr-edit-global-bank-code"
            />
            <FieldError id="hr-edit-bank">{fields.of('bankCode')}</FieldError>
          </>
        ) : (
          <BankSelect
            id="hr-edit-bank"
            value={draft.bank}
            disabled={draft.clear.bank}
            onChange={(code) => onChange({ ...draft, bank: code })}
          />
        )}
        {employee.bankCode !== null && (
          <ClearStoredCheckbox
            checked={draft.clear.bank}
            label={t('clearStored')}
            onChange={(checked) => {
              onChange({ ...draft, clear: { ...draft.clear, bank: checked } });
              if (checked) fields.edit('bankCode');
            }}
            testId="hr-edit-clear-bank"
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
        <Label htmlFor="hr-edit-tax">{isGlobalOrg ? t('globalTaxCode') : t('taxCode')}</Label>
        <Input
          {...fieldControl('hr-edit-tax', { error: Boolean(fields.of('taxCode')) })}
          value={draft.tax}
          inputMode={isGlobalOrg ? undefined : 'numeric'}
          maxLength={isGlobalOrg ? 30 : 20}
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
      {(!isGlobalOrg || employee.insuranceNumber !== null) && (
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
      )}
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
        <Button type="submit" className={HR_PHONE_TARGET} loading={pending} disabled={!hasChange} data-testid="hr-edit-save">
          {t('save')}
        </Button>
        <Button type="button" variant="ghost" className={HR_PHONE_TARGET} onClick={onCancel} data-testid="hr-edit-cancel">
          {t('cancel')}
        </Button>
      </div>
    </form>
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
  orgSlug = '',
  isGlobalOrg = false,
  onOpenRenewal,
  initialProbationOpen = false,
  initialOffboardingOpen = false,
  initialContractsOpen = false,
  focusHeadingTick = 0,
  inSheet = false,
  quickTab,
  onQuickTabChange,
  onEmployeeEnded,
}: {
  employeeId: string;
  owner: boolean;
  onClose: () => void;
  departments?: readonly HrDepartmentView[] | undefined;
  entities?: readonly LegalEntity[] | undefined;
  members?: readonly OrgMemberOption[] | undefined;
  orgName?: string | null | undefined;
  orgTaxCode?: string | null | undefined;
  orgAddress?: string | null | undefined;
  orgSlug?: string | undefined;
  isGlobalOrg?: boolean | undefined;
  onOpenRenewal?: ((employeeId: string, mode?: HrContractRenewalMode) => void) | undefined;
  initialProbationOpen?: boolean | undefined;
  initialOffboardingOpen?: boolean | undefined;
  initialContractsOpen?: boolean | undefined;
  focusHeadingTick?: number | undefined;
  inSheet?: boolean | undefined;
  quickTab?: EmployeePeekQuickTab | undefined;
  onQuickTabChange?: ((tab: EmployeePeekQuickTab) => void) | undefined;
  onEmployeeEnded?: ((employeeId: string) => void) | undefined;
}) {
  const t = useTranslations('hrEmployees');
  const f = useFormat();
  const detailCurrency = useHrCurrency();
  const detailLocale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const signEnabled = useSignAppEnabled();
  // The opened numbers are not kept in the cache once the card closes (gcTime 0).
  const q = useQuery({ ...orpc.hr.payroll.employees.get.queryOptions({ input: { employeeId } }), ...HR_ONCE, gcTime: 0 });
  const headingRef = useRef<HTMLHeadingElement>(null);
  const probationPanelAnchorRef = useRef<HTMLDivElement>(null);
  const addendumPanelAnchorRef = useRef<HTMLDivElement>(null);
  const offboardingPanelAnchorRef = useRef<HTMLDivElement>(null);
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
    ...HR_ONCE,
    enabled: departments === undefined,
  });
  const activeDepartments = (departments ?? deptQuery.data ?? []).filter((d) => d.archivedAt === null);
  const [internalQuickTab, setInternalQuickTab] = useState<EmployeePeekQuickTab>('all');
  const activeQuickTab = quickTab ?? internalQuickTab;
  const setActiveQuickTab = (next: EmployeePeekQuickTab) => {
    if (onQuickTabChange) {
      onQuickTabChange(next);
    } else {
      setInternalQuickTab(next);
    }
  };
  const [shown, setShown] = useState(false);
  const [createdSelfOnboardingInvite, setCreatedSelfOnboardingInvite] = useState<HrPreboardingInviteCreated | null>(null);
  const detailOwnerAliveRef = useRef(true);
  useEffect(() => {
    detailOwnerAliveRef.current = true;
    setCreatedSelfOnboardingInvite(null);
    return () => {
      detailOwnerAliveRef.current = false;
      setCreatedSelfOnboardingInvite(null);
    };
  }, [employeeId, orgSlug]);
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
  const [jobPayChangeOpen, setJobPayChangeOpen] = useState(false);
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [certificatesOpen, setCertificatesOpen] = useState(false);
  const [documentsOpen, setDocumentsOpen] = useState(false);
  const [recognitionDisciplineOpen, setRecognitionDisciplineOpen] = useState(false);
  const [appraisalOpen, setAppraisalOpen] = useState(false);
  const [offboardingOpen, setOffboardingOpen] = useState(initialOffboardingOpen);
  useEffect(() => {
    if (initialOffboardingOpen) setOffboardingOpen(true);
  }, [initialOffboardingOpen]);
  useEffect(() => {
    if (!inSheet || loadedEmployeeId !== employeeId) return;
    const anchor = initialContractsOpen
      ? addendumPanelAnchorRef.current
      : initialProbationOpen
        ? probationPanelAnchorRef.current
        : initialOffboardingOpen
          ? offboardingPanelAnchorRef.current
          : null;
    if (!anchor) return;
    const scrollToPanel = () => {
      anchor.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    };
    if (typeof requestAnimationFrame === 'function') {
      const raf = requestAnimationFrame(scrollToPanel);
      return () => cancelAnimationFrame(raf);
    }
    scrollToPanel();
  }, [inSheet, loadedEmployeeId, employeeId, initialContractsOpen, initialProbationOpen, initialOffboardingOpen]);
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
      const invalidation = refreshHrEmployees();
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
      () =>
        client.hr.payroll.employments.add({
          employeeId,
          ...buildEmploymentPayload(terms, detailCurrency, detailLocale),
        }),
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
  const contractErrors = previewContractCheck(terms, detailCurrency, detailLocale).filter((item) => item.severity === 'error');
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
  const endEmployee = useMutation({
    mutationFn: () =>
      client.hr.payroll.employees.end({
        employeeId,
        endedOn,
        ...(assetOverrideNote.trim() ? { assetOverrideNote: assetOverrideNote.trim() } : {}),
      }),
    onSuccess: async () => {
      // Pin employeeId before invalidation drops the ended row from active list filtering (#9514).
      onEmployeeEnded?.(employeeId);
      const invalidation = refreshHrEmployees();
      toast(t('toast.employeeEnded'), 'success', { holdUntil: invalidation });
      await invalidation;
      setAssetOverrideNote('');
    },
    onError: (err: Error) => {
      if (!isStepUpRequired(err)) toast(errorMessage(err), 'error');
    },
  });
  const assetsQ = useQuery({
    ...orpc.hr.assets.list.queryOptions({ input: { employeeId } }),
    ...HR_ONCE,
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
  const employerEntity = entities?.find((ent) => ent.id === e.legalEntityId);
  const employerMeta = employerEntity
    ? { name: employerEntity.name, taxCode: employerEntity.taxCode ?? orgTaxCode ?? null, address: orgAddress ?? null }
    : orgName
      ? { name: orgName, taxCode: orgTaxCode ?? null, address: orgAddress ?? null }
      : null;

  const renderProfileFields = () => (
    <dl className="grid gap-2 text-sm sm:grid-cols-2">
      <div>
        <dt className="text-muted-foreground">{t('departments.field')}</dt>
        <dd data-testid="hr-employee-department">{e.departmentName ?? none}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground">{t('jobTitle')}</dt>
        <dd data-testid="hr-employee-job-title">{e.jobTitle ?? none}</dd>
      </div>
      <div className="min-w-0">
        <dt className="text-muted-foreground">{t('linkedMember')}</dt>
        <dd className="min-w-0" data-testid="hr-employee-linked-member">
          {active && linkableMembers.length > 0 ? (
            <div className="mt-1 space-y-1">
              <NativeSelect
                aria-label={t('linkedMember')}
                className={`w-full ${HR_PHONE_SELECT_TARGET}`}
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
        <dt className="text-muted-foreground">{isGlobalOrg ? t('globalIdentityNumber') : t('identityNumber')}</dt>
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
        <dt className="text-muted-foreground">{isGlobalOrg ? t('globalTaxCode') : t('taxCode')}</dt>
        <dd data-testid="hr-employee-tax">{e.taxCode === null ? none : shown ? e.taxCode : '••••••••'}</dd>
      </div>
      {(!isGlobalOrg || e.insuranceNumber !== null) && (
        <div>
          <dt className="text-muted-foreground">{t('insuranceNumber')}</dt>
          <dd data-testid="hr-employee-insurance">{e.insuranceNumber === null ? none : shown ? e.insuranceNumber : '••••••••'}</dd>
        </div>
      )}
      {e.phone && (
        <div>
          <dt className="text-muted-foreground">{t('phone')}</dt>
          <dd data-testid="hr-employee-phone">{e.phone}</dd>
        </div>
      )}
      {e.emergencyContact && (
        <div>
          <dt className="text-muted-foreground">{t('emergencyContact')}</dt>
          <dd data-testid="hr-employee-emergency-contact">{e.emergencyContact}</dd>
        </div>
      )}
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
  );

  const renderAuthorizationControl = () => (
    <>
      {active && (
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm" data-testid="hr-employee-authorized">
          <Checkbox checked={e.finalizationAuthorizedYears.includes(year)} disabled={authorize.isPending} onCheckedChange={(checked) => authorize.mutate(Boolean(checked))} />
          {t('authorizedYear', { year: String(year) })}
        </label>
      )}
      {authorize.error && <ErrorText>{errorMessage(authorize.error)}</ErrorText>}
    </>
  );

  const renderEditSection = () =>
    !e.erased ? (
      <div>
        {edit === null ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={`${HR_PHONE_TARGET} max-md:min-w-11`}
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
            isGlobalOrg={isGlobalOrg}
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
    ) : null;

  // One button on the page at a time: under the name, on every tab, for a person still employed whose terms are recorded.
  const renderJobPayChangeButton = () =>
    active && !e.erased && e.employments.length > 0 ? (
      <Button
        type="button"
        size="sm"
        className="min-h-11"
        aria-haspopup="dialog"
        onClick={() => setJobPayChangeOpen(true)}
        data-testid="hr-job-pay-change-open"
      >
        {t('jobPayChange.open')}
      </Button>
    ) : null;

  const renderTermsTable = (includeRenewalHeader: boolean) => (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">{t('termsTitle')}</h3>
        {includeRenewalHeader && active && e.employments.length > 0 && (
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
            ? [t('effectiveFrom'), t('contractType'), t('contractTermCol'), t('probationCol'), t('region'), t('baseWage', { currency: detailCurrency })]
            : signEnabled
              ? [t('effectiveFrom'), t('contractType'), t('contractTermCol'), t('probationCol'), t('region'), t('baseWage', { currency: detailCurrency }), t('sign.column'), '']
              : [t('effectiveFrom'), t('contractType'), t('contractTermCol'), t('probationCol'), t('region'), t('baseWage', { currency: detailCurrency }), '']
        }
        numeric={[5]}
      >
        {e.employments.map((row) => {
          const signEnvelope = signEnvelopesPending ? null : (signEnvelopeByEmployment.get(row.id) ?? null);
          const hasSignCellContent = signEnvelope !== null || (active && row.contractType !== 'none');
          return (
            <TableRow key={row.id} data-testid="hr-terms-row">
              <TableCell data-label={t('effectiveFrom')} className="tabular-nums">{f.date(row.effectiveFrom)}</TableCell>
              <TableCell data-label={t('contractType')}>{t(`contracts.${row.contractType}`)}</TableCell>
              <TableCell data-label={t('contractTermCol')}>{formatContractTermSummary(t, f, row)}</TableCell>
              <TableCell data-label={t('probationCol')}>{formatProbationSummary(t, f, row)}</TableCell>
              <TableCell data-label={t('region')}>{t('regionOption', { region: row.region })}</TableCell>
              <TableCell data-label={t('baseWage', { currency: detailCurrency })} className={HR_NUM_CELL}>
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
                          employer: employerMeta,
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
                    className={HR_PHONE_TARGET}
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
    </div>
  );

  const renderAddTermsBlock = () =>
    active ? (
      <div className="space-y-2">
        <div className="grid gap-3 sm:grid-cols-4" data-date-block>
          <TermsFields id="hr-terms" value={terms} isGlobalOrg={isGlobalOrg} onChange={(patch) => setTerms((s) => ({ ...s, ...patch }))} />
          <div className="sm:col-span-4">
            <Button className={HR_PHONE_TARGET} loading={addTerms.isPending} disabled={!termsValid(terms, detailCurrency, detailLocale) || contractErrors.length > 0} onClick={(ev) => { if (!datesBlockSave(ev.currentTarget)) addTerms.mutate(); }} data-testid="hr-terms-add">
              {t('addTerms')}
            </Button>
            <span className="ml-2 text-xs text-muted-foreground">{t('termsHint')}</span>
          </div>
        </div>
        {addTerms.error && <ErrorText>{errorMessage(addTerms.error)}</ErrorText>}
      </div>
    ) : null;

  const renderDependentsSection = () => (
    <div className="space-y-2">
      <h3 className="text-sm font-medium text-foreground">{t('dependentsTitle')}</h3>
      {e.dependents.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('dependentsEmpty')}</p>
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
                    <Button variant="ghost" size="sm" className={HR_PHONE_TARGET} loading={endDependent.isPending && endDependent.variables === d.id} onClick={() => endDependent.mutate(d.id)}>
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
            <NativeSelect id="hr-dep-relation" className="w-full max-w-full" value={dep.relation} onChange={(ev) => setDep({ ...dep, relation: ev.target.value as HrRelation })}>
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
            <Button className={HR_PHONE_TARGET} loading={addDependent.isPending} disabled={dep.name.trim() === ''} onClick={(ev) => { if (!datesBlockSave(ev.currentTarget)) addDependent.mutate(); }} data-testid="hr-dependent-add">
              {t('addDependent')}
            </Button>
          </div>
        </div>
      )}
      {(addDependent.error || endDependent.error) && <ErrorText>{errorMessage(addDependent.error ?? endDependent.error)}</ErrorText>}
    </div>
  );

  const renderAssetWarningBanner = () => (
    <>
      {assetsQ.isError && <LoadError error={assetsQ.error} refetch={assetsQ.refetch} isFetching={assetsQ.isFetching} />}
      {countUnreturnedAssets(assetsQ.data) > 0 && (
        <p className="text-xs font-medium text-warning" data-testid="hr-end-unreturned-warning">
          {t('endUnreturnedWarning', { count: f.number(countUnreturnedAssets(assetsQ.data)) })}
        </p>
      )}
    </>
  );

  const renderEndEmployeeSection = () =>
    active ? (
      <div className="space-y-3 border-t pt-4">
        {renderAssetWarningBanner()}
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
        {endEmployee.error && <ErrorText>{errorMessage(endEmployee.error)}</ErrorText>}
      </div>
    ) : null;

  const renderEraseSection = () =>
    owner && e.status === 'ended' && !e.erased ? (
      <div className="border-t pt-4">
        <p className="text-xs text-muted-foreground">{t('eraseHint')}</p>
        {confirmErase ? (
          <div className="mt-2 flex flex-wrap gap-2">
            <Button variant="destructive" className={HR_PHONE_TARGET} loading={erase.isPending} onClick={() => erase.mutate()} data-testid="hr-employee-erase-confirm">
              {t('eraseConfirm')}
            </Button>
            <Button variant="ghost" className={HR_PHONE_TARGET} onClick={() => setConfirmErase(false)}>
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
    ) : null;

  const renderRecordToggleButtons = (mode: 'all' | 'profile') => (
    <div className="space-y-4 border-t pt-4">
      <div className="flex flex-wrap gap-2">
        {mode === 'all' && (
          <>
            <Button variant="outline" size="sm" className={HR_PHONE_TARGET} aria-pressed={leaveOpen} onClick={() => setLeaveOpen((v) => !v)} data-testid="hr-leave-toggle">
              {t('leave.toggle')}
            </Button>
            <Button variant="outline" size="sm" className={HR_PHONE_TARGET} aria-pressed={severanceOpen} onClick={() => setSeveranceOpen((v) => !v)} data-testid="hr-severance-toggle">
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
          </>
        )}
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
        {mode === 'all' && (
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
        )}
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
        {mode === 'all' && (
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
        )}
      </div>
      {mode === 'all' && leaveOpen && <LeaveBalancePanel employeeId={e.id} />}
      {mode === 'all' && severanceOpen && <SeveranceCalculatorPanel employeeId={e.id} employeeEndedOn={e.endedOn} />}
      {mode === 'all' && probationOpen && (
        <div ref={probationPanelAnchorRef}>
          <HrProbationPanel
            employeeId={e.id}
            employments={e.employments}
            onConvertToOfficial={() => triggerRenewal(e.id, 'probation_conversion')}
          />
        </div>
      )}
      {mode === 'all' && addendumOpen && (
        <div ref={addendumPanelAnchorRef}>
          <HrAddendumPanel employee={e} signEnabled={signEnabled} employer={employerMeta} />
        </div>
      )}
      {timelineOpen && <HrCareerTimelinePanel employeeId={e.id} />}
      {mode === 'all' && assetsOpen && <HrAssetsPanel employeeId={e.id} active={active} />}
      {certificatesOpen && <HrEmployeeCertificatesPanel employeeId={e.id} active={active} {...(orgSlug ? { orgSlug } : {})} />}
      {documentsOpen && <HrEmployeeDocumentsPanel employeeId={e.id} active={active} />}
      {recognitionDisciplineOpen && <HrEmployeeRecognitionDisciplinePanel employeeId={e.id} active={active} />}
      {appraisalOpen && <HrEmployeeAppraisalPanel employeeId={e.id} active={active} />}
      {mode === 'all' && offboardingOpen && (
        <div ref={offboardingPanelAnchorRef}>
          <HrOffboardingPanel employeeId={e.id} defaultEndedOn={e.endedOn} />
        </div>
      )}
    </div>
  );

  const body = (
    <>
      {inSheet ? (
        <h3 ref={headingRef} tabIndex={-1} className="sr-only outline-none">
          {t('detailTitle', { name: e.displayName })}
        </h3>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <h2 ref={headingRef} tabIndex={-1} className="text-base font-medium text-foreground outline-none">
            {t('detailTitle', { name: e.displayName })}
          </h2>
          <Button variant="ghost" size="sm" className={HR_PHONE_TARGET} onClick={onClose}>
            {t('close')}
          </Button>
        </div>
      )}
      {!inSheet && e.contractAlerts.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1" data-testid="hr-employee-alerts">
          <ContractAlertBadges alerts={e.contractAlerts} />
        </div>
      )}
      {e.erased ? (
        <div className="mt-2 space-y-4">
          <p className="text-sm text-muted-foreground" data-testid="hr-employee-erased">
            {t('erasedNote')}
          </p>
          {renderTermsTable(false)}
          {renderDependentsSection()}
          <HrRecordMinutesPanel employeeId={e.id} />
        </div>
      ) : (
        <Tabs
          value={activeQuickTab}
          onValueChange={(next) => startTransition(() => setActiveQuickTab(next as EmployeePeekQuickTab))}
          className={inSheet ? 'space-y-4' : 'mt-3 space-y-4'}
          data-testid="hr-employee-peek-tabs"
        >
          {renderJobPayChangeButton()}
          <TabsList variant="line" className="w-full justify-start overflow-x-auto border-b border-border pb-1" aria-label={t('peek.drawerTabsLabel')}>
            {EMPLOYEE_PEEK_QUICK_TABS.map((tab) => (
              <TabsTrigger
                key={tab}
                value={tab}
                className="flex-none px-3 max-md:min-h-11"
                data-testid={`hr-employee-peek-tab-${tab}`}
              >
                {t(`peek.tabs.${tab}`)}
              </TabsTrigger>
            ))}
          </TabsList>

          <TabsContent value="all" className="space-y-5">
            {activeQuickTab === 'all' && (
              <>
                {renderProfileFields()}
                {renderAuthorizationControl()}
                {renderEditSection()}
                <HrEmployeeSelfOnboardingPanel
                  employeeId={e.id}
                  active={active}
                  isGlobalOrg={isGlobalOrg}
                  orgSlug={orgSlug}
                  createdInvite={createdSelfOnboardingInvite}
                  onCreatedInviteChange={setCreatedSelfOnboardingInvite}
                  ownerAliveRef={detailOwnerAliveRef}
                />
                <HrEmployeeJourneyPanel employeeId={e.id} defaultAnchorDate={e.endedOn} />
                {renderTermsTable(true)}
                {renderAddTermsBlock()}
                {renderDependentsSection()}
                {renderRecordToggleButtons('all')}
                {renderEndEmployeeSection()}
                <HrRecordMinutesPanel employeeId={e.id} />
                {renderEraseSection()}
              </>
            )}
          </TabsContent>

          <TabsContent value="timeline" className="space-y-5">
            {activeQuickTab === 'timeline' && (
              <>
                <HrEmployeeJourneyPanel employeeId={e.id} defaultAnchorDate={e.endedOn} />
                <HrEmployeeLifecycleTimelinePanel employee={e} employer={employerMeta} signEnabled={signEnabled} />
              </>
            )}
          </TabsContent>

          <TabsContent value="profile" className="space-y-5">
            {activeQuickTab === 'profile' && (
              <>
                {renderProfileFields()}
                {renderEditSection()}
                <HrEmployeeSelfOnboardingPanel
                  employeeId={e.id}
                  active={active}
                  isGlobalOrg={isGlobalOrg}
                  orgSlug={orgSlug}
                  createdInvite={createdSelfOnboardingInvite}
                  onCreatedInviteChange={setCreatedSelfOnboardingInvite}
                  ownerAliveRef={detailOwnerAliveRef}
                />
                {renderDependentsSection()}
                <HrProbationPanel
                  employeeId={e.id}
                  employments={e.employments}
                  onConvertToOfficial={() => triggerRenewal(e.id, 'probation_conversion')}
                />
                <HrOffboardingPanel employeeId={e.id} defaultEndedOn={e.endedOn} />
                {renderRecordToggleButtons('profile')}
                {renderEndEmployeeSection()}
                <HrRecordMinutesPanel employeeId={e.id} />
                {renderEraseSection()}
              </>
            )}
          </TabsContent>

          <TabsContent value="contracts" className="space-y-5">
            {activeQuickTab === 'contracts' && (
              <>
                {renderTermsTable(true)}
                <HrAddendumPanel employee={e} signEnabled={signEnabled} employer={employerMeta} />
                <HrProbationPanel
                  employeeId={e.id}
                  employments={e.employments}
                  onConvertToOfficial={() => triggerRenewal(e.id, 'probation_conversion')}
                />
              </>
            )}
          </TabsContent>

          <TabsContent value="compensation" className="space-y-5">
            {activeQuickTab === 'compensation' && (
              <>
                {renderTermsTable(false)}
                {renderAuthorizationControl()}
                {renderAddTermsBlock()}
                <HrAddendumPanel employee={e} signEnabled={signEnabled} employer={employerMeta} />
              </>
            )}
          </TabsContent>

          <TabsContent value="assets" className="space-y-5">
            {activeQuickTab === 'assets' && (
              <>
                {renderAssetWarningBanner()}
                <HrAssetsPanel employeeId={e.id} active={active} />
              </>
            )}
          </TabsContent>

          <TabsContent value="leave" className="space-y-5">
            {activeQuickTab === 'leave' && (
              <>
                <LeaveBalancePanel employeeId={e.id} />
                <SeveranceCalculatorPanel employeeId={e.id} employeeEndedOn={e.endedOn} />
              </>
            )}
          </TabsContent>
        </Tabs>
      )}
      {jobPayChangeOpen && !e.erased && (
        <HrJobPayChangeDrawer
          employee={e}
          departments={activeDepartments}
          employer={employerMeta}
          signEnabled={signEnabled}
          onConvertProbation={() => {
            setJobPayChangeOpen(false);
            triggerRenewal(e.id, 'probation_conversion');
          }}
          onClose={() => setJobPayChangeOpen(false)}
        />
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
    </>
  );

  if (inSheet) {
    return <div className="space-y-4">{body}</div>;
  }

  return (
    <Card className="mb-6 block p-4" data-testid="hr-employee-detail">
      {body}
    </Card>
  );
}

export interface HrEmployeePeekSheetProps {
  open: boolean;
  peek: ListPeekNav<HrEmployeeSummary>;
  employeeId: string | null;
  summary: HrEmployeeSummary | null;
  owner: boolean;
  departments: readonly HrDepartmentView[];
  entities: readonly LegalEntity[];
  members: readonly OrgMemberOption[];
  orgName?: string | null | undefined;
  orgTaxCode?: string | null | undefined;
  orgAddress?: string | null | undefined;
  orgSlug?: string | undefined;
  isGlobalOrg?: boolean | undefined;
  quickTab: EmployeePeekQuickTab;
  onQuickTabChange: (tab: EmployeePeekQuickTab) => void;
  onOpenRenewal: (employeeId: string, mode?: HrContractRenewalMode) => void;
  initialProbationOpen?: boolean | undefined;
  initialOffboardingOpen?: boolean | undefined;
  initialContractsOpen?: boolean | undefined;
  focusHeadingTick?: number | undefined;
  onEmployeeEnded?: ((employeeId: string) => void) | undefined;
  onClose: () => void;
}

export function HrEmployeePeekSheet({
  open,
  peek,
  employeeId,
  summary,
  owner,
  departments,
  entities,
  members,
  orgName,
  orgTaxCode,
  orgAddress,
  orgSlug = '',
  isGlobalOrg = false,
  quickTab,
  onQuickTabChange,
  onOpenRenewal,
  initialProbationOpen = false,
  initialOffboardingOpen = false,
  initialContractsOpen = false,
  focusHeadingTick = 0,
  onEmployeeEnded,
  onClose,
}: HrEmployeePeekSheetProps) {
  const t = useTranslations('hrEmployees');
  const tc = useTranslations('common');
  // Share Detail's exact employees.get query key + gcTime so header state reflects live edits/erasure immediately.
  const liveLookupId = open && employeeId ? employeeId : '';
  const liveQuery = useQuery({
    ...orpc.hr.payroll.employees.get.queryOptions({ input: { employeeId: liveLookupId } }),
    ...HR_ONCE,
    enabled: Boolean(liveLookupId),
    gcTime: 0,
  });
  const liveEmployee = liveLookupId && liveQuery.data?.id === liveLookupId ? liveQuery.data : null;
  const headerSource = liveEmployee ?? summary;
  const displayTitle = headerSource ? headerSource.displayName : t('title');
  const displayDescription = headerSource
    ? [headerSource.departmentName, headerSource.jobTitle].filter(Boolean).join(' - ') || undefined
    : undefined;
  const hasBadges = Boolean(headerSource && (headerSource.status === 'ended' || headerSource.contractAlerts.length > 0));

  return (
    <PeekSheet
      open={open}
      onClose={onClose}
      peekId={peek.peekId}
      size="wide"
      closeLabel={tc('close')}
      data-testid="hr-employee-detail"
      title={displayTitle}
      description={displayDescription}
      badges={
        hasBadges && headerSource ? (
          <span className="inline-flex flex-wrap items-center gap-1.5" data-testid="hr-employee-alerts">
            {headerSource.status === 'ended' && <Badge variant="secondary">{t('ended')}</Badge>}
            <ContractAlertBadges alerts={headerSource.contractAlerts} spaced={false} />
          </span>
        ) : undefined
      }
      positionLabel={
        peek.open && peek.total > 0
          ? tc('peek.position', { index: String(peek.activeIndex + 1), total: String(peek.total) })
          : undefined
      }
      canPrevious={peek.open && peek.canPrevious}
      canNext={peek.open && peek.canNext}
      onPrevious={peek.open ? () => peek.step(-1) : undefined}
      onNext={peek.open ? () => peek.step(1) : undefined}
    >
      {open && employeeId ? (
        <Detail
          key={employeeId}
          inSheet
          employeeId={employeeId}
          owner={owner}
          departments={departments}
          entities={entities}
          members={members}
          orgName={orgName ?? null}
          orgTaxCode={orgTaxCode ?? null}
          orgAddress={orgAddress ?? null}
          orgSlug={orgSlug}
          isGlobalOrg={isGlobalOrg}
          onOpenRenewal={onOpenRenewal}
          initialProbationOpen={initialProbationOpen}
          initialOffboardingOpen={initialOffboardingOpen}
          initialContractsOpen={initialContractsOpen}
          focusHeadingTick={focusHeadingTick}
          quickTab={quickTab}
          onQuickTabChange={onQuickTabChange}
          onEmployeeEnded={onEmployeeEnded}
          onClose={onClose}
        />
      ) : null}
    </PeekSheet>
  );
}
