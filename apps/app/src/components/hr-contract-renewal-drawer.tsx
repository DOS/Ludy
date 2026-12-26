// SPDX-License-Identifier: AGPL-3.0-only
// Stage 9C (S9-3, #6011): 1-click probation conversion & Vietnam Labor Code Art. 20 contract renewal drawer.
// Pre-fills next `payroll_employment` terms, deterministically blocks 3rd consecutive fixed-term contracts
// without explicit audited statutory exceptions, supports Ly (`hr.addendum_check`) P1 check, and hands off
// generated Labor Contract PDFs with `{{signature, r1}}` / `{{signature, r2}}` to Ludy Ky ket (or downloads PDF).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_ART20_EXCEPTION_CODES,
  HR_CONTRACT_FORMS,
  HR_CONTRACT_RENEWAL_MODES,
  HR_CONTRACT_TYPES,
  HR_PAY_BASES,
  HR_PAY_FUNCTIONS,
  HR_REGIONS,
  isValidScheduledHoursPerDay,
  vietnamToday,
  type HrArt20ExceptionCode,
  type HrContractForm,
  type HrContractRenewInput,
  type HrContractRenewalCheckResult,
  type HrContractRenewalMode,
  type HrContractRenewalPreviewResult,
  type HrContractType,
  type HrEmploymentView,
  type HrPayBasis,
  type HrPayFunction,
  type HrRegion,
  type LegalEntity,
} from '@ludy/kernel-contract';
import {
  checkLaborContractTerms,
  deriveFixedTermEndDateIso,
  resolveSuggestedRenewalSchedule,
  type LaborContractFinding,
} from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Textarea } from '@ludy/ui/components/textarea';
import {
  createHrContractSignHandoffAttempt,
  performHrContractSignHandoff,
  type HrContractSignHandoffAttempt,
} from './hr-contract-sign-handoff.tsx';
import { ErrorText, LoadError, TableSkeleton } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import type { Locale } from '../i18n/locale.ts';
import {
  formatHrCanonicalForLocale,
  normalizeHrCurrencyInput,
  normalizeHrRateInput,
  sanitizeHrMoneyInput,
  useHrCurrency,
} from '../lib/hr-currency.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_TARGET = 'max-md:min-h-11';
const WAGE_RE = /^\d{1,16}(\.\d{1,4})?$/;
const POSITIVE_WAGE_RE = /^(?:0\.\d*[1-9]\d*|[1-9]\d*(\.\d{1,4})?)$/;

function parseRenewalMoney(
  raw: string,
  currency?: string,
  locale?: Locale,
  unchangedRaw?: string,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (currency && locale) {
    const parsed = normalizeHrCurrencyInput(trimmed, currency, locale);
    if (parsed !== '') return parsed;
    if (unchangedRaw !== undefined && trimmed === unchangedRaw.trim()) {
      const canonical = locale === 'vi' ? trimmed.replace(',', '.') : trimmed;
      if (WAGE_RE.test(canonical)) return canonical;
    }
    return '';
  }
  return trimmed;
}

function parseRenewalRate(
  raw: string,
  locale?: Locale,
  unchangedRaw?: string,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (locale) {
    const parsed = normalizeHrRateInput(trimmed, locale, 4);
    if (parsed !== '') return parsed;
    if (unchangedRaw !== undefined && trimmed === unchangedRaw.trim()) {
      const canonical = locale === 'vi' ? trimmed.replace(',', '.') : trimmed;
      if (WAGE_RE.test(canonical)) return canonical;
    }
    return '';
  }
  return trimmed;
}

export interface RenewalFormState {
  mode: HrContractRenewalMode;
  effectiveFrom: string;
  contractType: HrContractType;
  contractForm: HrContractForm | '';
  termMonths: string;
  contractEndOn: string;
  fixedTermSequence: '' | '1' | '2';
  region: HrRegion;
  payFunction: HrPayFunction;
  payBasis: HrPayBasis;
  baseWage: string;
  hourlyRate: string;
  pieceRate: string;
  scheduledHoursPerDay: string;
  taxResident: boolean;
  useArt20Exception: boolean;
  art20ExceptionCode: HrArt20ExceptionCode | '';
  art20ExceptionNote: string;
}

export function buildRenewalFormState(
  preview: HrContractRenewalPreviewResult,
  locale?: Locale,
  currency?: string,
): RenewalFormState {
  const s = preview.suggested;
  const fmtRate = (v: string) => (locale ? formatHrCanonicalForLocale(v, locale) : v);
  const fmtWage = (v: string) => (locale ? formatHrCanonicalForLocale(v, locale, currency) : v);
  return {
    mode: s.mode,
    effectiveFrom: s.effectiveFrom,
    contractType: s.contractType,
    contractForm: s.contractForm ?? 'electronic',
    termMonths: s.termMonths !== null ? String(s.termMonths) : '',
    contractEndOn: s.contractEndOn ?? '',
    fixedTermSequence: s.fixedTermSequence === 1 ? '1' : s.fixedTermSequence === 2 ? '2' : '',
    region: s.region,
    payFunction: s.payFunction,
    payBasis: s.payBasis,
    baseWage: fmtWage(s.baseWage),
    hourlyRate: s.hourlyRate ? fmtRate(s.hourlyRate) : '',
    pieceRate: s.pieceRate ? fmtRate(s.pieceRate) : '',
    scheduledHoursPerDay: s.scheduledHoursPerDay ?? '',
    taxResident: s.taxResident,
    useArt20Exception: false,
    art20ExceptionCode: preview.isForeign ? 'foreign_employee' : '',
    art20ExceptionNote: '',
  };
}

export interface LocalRenewalValidation {
  valid: boolean;
  art20Blocked: boolean;
  foreignMismatch: boolean;
  effectiveNotNewer: boolean;
  scheduledHoursInvalid: boolean;
  wageInvalid: boolean;
  contractErrors: LaborContractFinding[];
  contractWarnings: LaborContractFinding[];
}

export function evaluateLocalRenewalState(
  form: RenewalFormState,
  preview: Pick<HrContractRenewalPreviewResult, 'current' | 'art20' | 'isForeign'>,
  currency?: string,
  locale?: Locale,
  initial?: Pick<RenewalFormState, 'baseWage' | 'hourlyRate' | 'pieceRate'> | null,
): LocalRenewalValidation {
  const effectiveNotNewer = Boolean(preview.current && form.effectiveFrom <= preview.current.effectiveFrom);
  const scheduledHoursInvalid =
    form.payBasis === 'hourly' &&
    form.scheduledHoursPerDay.trim() !== '' &&
    !isValidScheduledHoursPerDay(form.scheduledHoursPerDay);

  const parsedBaseWage = parseRenewalMoney(form.baseWage, currency, locale, initial?.baseWage);
  const parsedHourlyRate = parseRenewalRate(form.hourlyRate, locale, initial?.hourlyRate);
  const parsedPieceRate = parseRenewalRate(form.pieceRate, locale, initial?.pieceRate);

  const wageInvalid =
    (form.payBasis === 'hourly'
      ? !POSITIVE_WAGE_RE.test(parsedHourlyRate)
      : form.payBasis === 'piece_rate'
        ? !POSITIVE_WAGE_RE.test(parsedPieceRate)
        : !WAGE_RE.test(parsedBaseWage)) ||
    (form.baseWage.trim() !== '' && !WAGE_RE.test(parsedBaseWage));

  const termMonthsNum =
    form.termMonths.trim() === ''
      ? null
      : /^\d+$/.test(form.termMonths.trim())
        ? Number(form.termMonths.trim())
        : Number.NaN;
  const derivedEnd =
    form.contractEndOn.trim() !== ''
      ? form.contractEndOn.trim()
      : form.contractType === 'fixed_term' && termMonthsNum !== null && Number.isInteger(termMonthsNum)
        ? deriveFixedTermEndDateIso(form.effectiveFrom, termMonthsNum)
        : null;

  const contractualWage =
    form.payBasis === 'hourly'
      ? parsedHourlyRate
      : form.payBasis === 'piece_rate'
        ? parsedPieceRate
        : parsedBaseWage;

  const isMidTermProbationConversion =
    form.mode === 'probation_conversion' &&
    form.contractType === 'fixed_term' &&
    preview.art20.consecutiveFixedTermCount === 1 &&
    preview.current?.contractType === 'fixed_term' &&
    preview.art20.activeFixedTermEndOn !== null &&
    form.effectiveFrom <= preview.art20.activeFixedTermEndOn &&
    derivedEnd === preview.art20.activeFixedTermEndOn &&
    (form.fixedTermSequence === '' || Number(form.fixedTermSequence) === 1);

  const isDefiniteTerm = form.contractType === 'fixed_term' || form.contractType === 'none';
  const art20NeedsOverride = preview.art20.mustConvertToIndefinite && isDefiniteTerm;
  const foreignMismatch =
    art20NeedsOverride &&
    form.useArt20Exception &&
    form.art20ExceptionCode === 'foreign_employee' &&
    !preview.isForeign;
  const art20OverrideComplete =
    form.useArt20Exception &&
    form.art20ExceptionCode !== '' &&
    form.art20ExceptionNote.trim().length >= 5 &&
    !foreignMismatch;
  const art20Blocked = art20NeedsOverride && !art20OverrideComplete;

  const effectiveSeq =
    form.contractType === 'fixed_term'
      ? art20NeedsOverride && art20OverrideComplete
        ? 2
        : form.fixedTermSequence === ''
          ? null
          : Number(form.fixedTermSequence)
      : form.fixedTermSequence === ''
        ? null
        : Number(form.fixedTermSequence);

  const checkStartDate =
    isMidTermProbationConversion && preview.art20.activeContractStartDate
      ? preview.art20.activeContractStartDate
      : form.effectiveFrom;

  const check = checkLaborContractTerms({
    contractKind: form.contractType === 'none' ? 'under_one_month' : form.contractType,
    ...(form.contractForm !== '' ? { form: form.contractForm } : {}),
    startDate: checkStartDate,
    endDate: derivedEnd,
    termMonths: form.contractType === 'fixed_term' ? termMonthsNum : null,
    fixedTermSequence: effectiveSeq,
    ...(WAGE_RE.test(contractualWage) ? { contractWage: contractualWage } : {}),
    probation: null,
  });

  const contractErrors = check.findings.filter((f) => f.severity === 'error');
  const contractWarnings = check.findings.filter((f) => f.severity === 'warning');

  return {
    valid:
      Boolean(form.effectiveFrom) &&
      !effectiveNotNewer &&
      !scheduledHoursInvalid &&
      !wageInvalid &&
      !art20Blocked &&
      !foreignMismatch &&
      contractErrors.length === 0,
    art20Blocked,
    foreignMismatch,
    effectiveNotNewer,
    scheduledHoursInvalid,
    wageInvalid,
    contractErrors,
    contractWarnings,
  };
}

export function buildRenewCommandInput(
  employeeId: string,
  form: RenewalFormState,
  expectedLatestEmploymentId?: string | null,
  currency?: string,
  locale?: Locale,
  initial?: Pick<RenewalFormState, 'baseWage' | 'hourlyRate' | 'pieceRate'> | null,
): HrContractRenewInput {
  const termMonthsRaw = form.termMonths.trim();
  const termMonthsNum = termMonthsRaw !== '' && /^\d+$/.test(termMonthsRaw) ? Number(termMonthsRaw) : null;
  const derivedEnd =
    form.contractEndOn.trim() !== ''
      ? form.contractEndOn.trim()
      : form.contractType === 'fixed_term' && termMonthsNum !== null
        ? deriveFixedTermEndDateIso(form.effectiveFrom, termMonthsNum)
        : null;
  const scheduledRaw = form.scheduledHoursPerDay.trim();
  const parsedBaseWage = parseRenewalMoney(form.baseWage, currency, locale, initial?.baseWage);
  const parsedHourlyRate = parseRenewalRate(form.hourlyRate, locale, initial?.hourlyRate);
  const parsedPieceRate = parseRenewalRate(form.pieceRate, locale, initial?.pieceRate);

  return {
    employeeId,
    mode: form.mode,
    effectiveFrom: form.effectiveFrom,
    contractType: form.contractType,
    region: form.region,
    baseWage: parsedBaseWage || '0',
    payFunction: form.payFunction,
    payBasis: form.payBasis,
    hourlyRate: form.payBasis === 'hourly' ? parsedHourlyRate : null,
    pieceRate: form.payBasis === 'piece_rate' ? parsedPieceRate : null,
    scheduledHoursPerDay: form.payBasis === 'hourly' && scheduledRaw !== '' ? scheduledRaw : null,
    taxResident: form.taxResident,
    contractForm: form.contractForm === '' ? null : form.contractForm,
    termMonths: form.contractType === 'fixed_term' ? termMonthsNum : null,
    contractEndOn: form.contractType === 'indefinite' ? null : derivedEnd,
    fixedTermSequence:
      form.contractType === 'fixed_term'
        ? form.fixedTermSequence === '1'
          ? 1
          : form.fixedTermSequence === '2'
            ? 2
            : null
        : null,
    ...(expectedLatestEmploymentId !== undefined ? { expectedLatestEmploymentId } : {}),
    ...(form.useArt20Exception && form.art20ExceptionCode !== ''
      ? {
          art20ExceptionCode: form.art20ExceptionCode,
          art20ExceptionNote: form.art20ExceptionNote.trim(),
        }
      : {}),
  };
}

function toCreatedEmploymentView(employmentId: string, input: HrContractRenewInput): HrEmploymentView {
  return {
    id: employmentId,
    effectiveFrom: input.effectiveFrom,
    contractType: input.contractType,
    region: input.region,
    baseWage: input.baseWage ?? '0',
    payFunction: input.payFunction ?? 'admin',
    payBasis: input.payBasis ?? 'monthly',
    hourlyRate: input.hourlyRate ?? null,
    pieceRate: input.pieceRate ?? null,
    scheduledHoursPerDay: input.scheduledHoursPerDay ?? null,
    taxResident: input.taxResident ?? true,
    contractForm: input.contractForm ?? null,
    termMonths: input.termMonths ?? null,
    contractEndOn: input.contractEndOn ?? null,
    fixedTermSequence: input.fixedTermSequence ?? null,
    probationRoleTier: null,
    probationEndOn: null,
    probationWage: null,
  };
}

function downloadPdfBase64(result: { filename: string; contentType: string; pdfBase64: string }): void {
  const binary = atob(result.pdfBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: result.contentType || 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = result.filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface HrContractRenewalDrawerProps {
  open: boolean;
  employeeId: string | null;
  initialMode?: HrContractRenewalMode;
  signEnabled: boolean;
  entities?: readonly LegalEntity[];
  orgName?: string | null;
  orgTaxCode?: string | null;
  orgAddress?: string | null;
  onClose: () => void;
  onCompleted?: (result: { employeeId: string; employmentId: string }) => void;
}

function renewalDraftSignature(employeeId: string, form: RenewalFormState): string {
  return JSON.stringify([
    employeeId,
    form.mode,
    form.effectiveFrom,
    form.contractType,
    form.contractForm,
    form.termMonths.trim(),
    form.contractEndOn.trim(),
    form.fixedTermSequence,
    form.region,
    form.payFunction,
    form.payBasis,
    form.baseWage.trim(),
    form.hourlyRate.trim(),
    form.pieceRate.trim(),
    form.scheduledHoursPerDay.trim(),
    form.taxResident,
    form.useArt20Exception,
    form.art20ExceptionCode,
    form.art20ExceptionNote.trim(),
  ]);
}

export function HrContractRenewalDrawer({
  open,
  employeeId,
  initialMode,
  signEnabled,
  entities,
  orgName = null,
  orgTaxCode = null,
  orgAddress = null,
  onClose,
  onCompleted,
}: HrContractRenewalDrawerProps) {
  const uid = useId();
  const t = useTranslations('hrEmployees');
  const tr = useTranslations('hrEmployees.renewal');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const { locale } = useLocaleSetting();
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };
  const navigate = useNavigate();

  const previewQ = useQuery({
    ...orpc.hr.contract.renewalPreview.queryOptions({
      input: {
        employeeId: employeeId ?? '00000000-0000-0000-0000-000000000000',
        ...(initialMode ? { mode: initialMode } : {}),
      },
    }),
    enabled: open && Boolean(employeeId),
    ...ONCE,
    gcTime: 0,
  });

  const preview = previewQ.data;
  const scopeKey = open && employeeId ? `${employeeId}|${initialMode ?? 'auto'}` : null;
  const [seededScope, setSeededScope] = useState<string | null>(null);
  const [formState, setFormState] = useState<RenewalFormState | null>(null);
  const [lyCheckState, setLyCheckState] = useState<{
    signature: string;
    result: HrContractRenewalCheckResult;
  } | null>(null);
  const [createdEmployment, setCreatedEmployment] = useState<HrEmploymentView | null>(null);
  const handoffAttemptRef = useRef<HrContractSignHandoffAttempt | null>(null);

  const initialSuggestedForm: RenewalFormState | null =
    open && preview && preview.employeeId === employeeId
      ? buildRenewalFormState(preview, locale, orgCurrency)
      : null;
  const form: RenewalFormState | null = formState ?? initialSuggestedForm;

  const activeDraftSignature =
    open && employeeId && form ? renewalDraftSignature(employeeId, form) : null;
  const currentDraftSignatureRef = useRef<string | null>(null);
  currentDraftSignatureRef.current = activeDraftSignature;
  const lyCheck =
    lyCheckState !== null && activeDraftSignature !== null && lyCheckState.signature === activeDraftSignature
      ? lyCheckState.result
      : null;

  useEffect(() => {
    if (!open) {
      setSeededScope(null);
      setFormState(null);
      setLyCheckState(null);
      setCreatedEmployment(null);
      handoffAttemptRef.current = null;
      return;
    }
    if (preview && scopeKey && seededScope !== scopeKey && preview.employeeId === employeeId) {
      setSeededScope(scopeKey);
      setFormState(buildRenewalFormState(preview, locale, orgCurrency));
      setLyCheckState(null);
      setCreatedEmployment(null);
      handoffAttemptRef.current = null;
    }
  }, [open, preview, scopeKey, seededScope, employeeId, locale, orgCurrency]);

  const patchForm = (patch: Partial<RenewalFormState>) => {
    setFormState((prevState) => {
      const prev =
        prevState ??
        (open && preview && preview.employeeId === employeeId
          ? buildRenewalFormState(preview, locale, orgCurrency)
          : null);
      if (!prev) return prev;
      let next = { ...prev, ...patch };
      if (patch.mode !== undefined && patch.mode !== prev.mode && preview) {
        const schedule = resolveSuggestedRenewalSchedule({
          mode: patch.mode,
          latestEffectiveFrom: preview.current?.effectiveFrom ?? null,
          latestContractType: preview.current?.contractType ?? null,
          latestTermMonths: preview.current?.termMonths ?? null,
          latestContractEndOn: preview.current?.contractEndOn ?? null,
          latestProbationEndOn:
            preview.latestProbationReview?.extendedUntil ??
            preview.current?.probationEndOn ??
            preview.latestProbationReview?.probationEndOn ??
            null,
          todayVn: vietnamToday(),
          art20: preview.art20,
        });
        next = {
          ...next,
          effectiveFrom: schedule.effectiveFrom,
          contractType: schedule.contractType,
          termMonths: schedule.termMonths !== null ? String(schedule.termMonths) : '',
          contractEndOn: schedule.contractEndOn ?? '',
          fixedTermSequence:
            schedule.fixedTermSequence === 1 ? '1' : schedule.fixedTermSequence === 2 ? '2' : '',
          ...(schedule.contractType === 'indefinite' ? { useArt20Exception: false } : {}),
        };
        return next;
      }
      if (patch.contractType === 'indefinite') {
        next.termMonths = '';
        next.contractEndOn = '';
        next.fixedTermSequence = '';
        next.useArt20Exception = false;
      } else if (patch.contractType === 'fixed_term' && prev.contractType !== 'fixed_term' && preview) {
        if (next.termMonths === '') next.termMonths = String(preview.current?.termMonths ?? 12);
        const derived = deriveFixedTermEndDateIso(next.effectiveFrom, Number(next.termMonths));
        if (derived) next.contractEndOn = derived;
        next.fixedTermSequence =
          preview.art20.nextFixedTermSequence === 1
            ? '1'
            : preview.art20.nextFixedTermSequence === 2
              ? '2'
              : '2';
      } else if (patch.contractType === 'none') {
        next.termMonths = '';
        next.contractEndOn = '';
        next.fixedTermSequence = '';
      }
      if (
        (patch.effectiveFrom !== undefined || patch.termMonths !== undefined) &&
        next.contractType === 'fixed_term' &&
        /^\d+$/.test(next.termMonths.trim())
      ) {
        const derived = deriveFixedTermEndDateIso(next.effectiveFrom, Number(next.termMonths.trim()));
        if (derived && patch.contractEndOn === undefined) {
          next.contractEndOn = derived;
        }
      }
      return next;
    });
    setLyCheckState(null);
  };

  const lyMutation = useMutation({
    mutationFn: async () => {
      if (!employeeId || !form) throw new Error(tr('missingFormState'));
      const submittedSignature = renewalDraftSignature(employeeId, form);
      const termMonthsNum =
        form.termMonths.trim() !== '' && /^\d+$/.test(form.termMonths.trim())
          ? Number(form.termMonths.trim())
          : null;
      const result = await client.hr.contract.renewalCheck({
        employeeId,
        mode: form.mode,
        effectiveFrom: form.effectiveFrom,
        contractType: form.contractType,
        contractForm: form.contractForm === '' ? null : form.contractForm,
        termMonths: form.contractType === 'fixed_term' ? termMonthsNum : null,
        contractEndOn: form.contractEndOn.trim() !== '' ? form.contractEndOn.trim() : null,
        fixedTermSequence:
          form.contractType === 'fixed_term' && (form.fixedTermSequence === '1' || form.fixedTermSequence === '2')
            ? Number(form.fixedTermSequence)
            : null,
        payBasis: form.payBasis,
        baseWage: parseRenewalMoney(form.baseWage, orgCurrency, locale, initialSuggestedForm?.baseWage) || '0',
        hourlyRate:
          form.payBasis === 'hourly'
            ? parseRenewalRate(form.hourlyRate, locale, initialSuggestedForm?.hourlyRate)
            : null,
        pieceRate:
          form.payBasis === 'piece_rate'
            ? parseRenewalRate(form.pieceRate, locale, initialSuggestedForm?.pieceRate)
            : null,
        scheduledHoursPerDay:
          form.payBasis === 'hourly' && form.scheduledHoursPerDay.trim() !== ''
            ? form.scheduledHoursPerDay.trim()
            : null,
        ...(form.useArt20Exception && form.art20ExceptionCode !== ''
          ? {
              art20ExceptionCode: form.art20ExceptionCode,
              ...(form.art20ExceptionNote.trim() ? { art20ExceptionNote: form.art20ExceptionNote.trim() } : {}),
            }
          : {}),
        language: locale === 'en' ? 'en' : 'vi',
        withAi: true,
      });
      return { signature: submittedSignature, result };
    },
    onSuccess: ({ signature, result }) => {
      if (currentDraftSignatureRef.current === signature) {
        setLyCheckState({ signature, result });
      }
    },
  });

  const submitMutation = useMutation({
    mutationFn: async (target: 'esign' | 'pdf') => {
      if (!employeeId || !preview || !form) throw new Error(tr('missingFormState'));
      let employmentView = createdEmployment;
      if (!employmentView) {
        const renewPayload = buildRenewCommandInput(
          employeeId,
          form,
          preview.current?.id ?? null,
          orgCurrency,
          locale,
          initialSuggestedForm,
        );
        const res = await client.hr.contract.renew(renewPayload);
        if (!res.employmentId) {
          throw new Error(tr('createTermsFailed'));
        }
        employmentView = toCreatedEmploymentView(res.employmentId, renewPayload);
        setCreatedEmployment(employmentView);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: orpc.hr.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.today.list.queryKey() }),
        ]);
        onCompleted?.({ employeeId, employmentId: res.employmentId });
      }

      if (target === 'esign' && signEnabled) {
        if (!handoffAttemptRef.current) {
          handoffAttemptRef.current = createHrContractSignHandoffAttempt();
        }
        const employerEntity = entities?.find((ent) => ent.id === preview.legalEntityId);
        const employer = employerEntity
          ? {
              name: employerEntity.name,
              taxCode: employerEntity.taxCode ?? orgTaxCode ?? null,
              address: orgAddress ?? null,
            }
          : orgName
            ? { name: orgName, taxCode: orgTaxCode ?? null, address: orgAddress ?? null }
            : null;
        await performHrContractSignHandoff({
          source: {
            employment: employmentView,
            employee: {
              id: preview.employeeId,
              displayName: preview.displayName,
              legalEntityId: preview.legalEntityId,
              departmentName: preview.departmentName,
              jobTitle: preview.jobTitle,
            },
            employer,
          },
          slug,
          envelopeTitle: t('sign.envelopeTitle', {
            name: preview.displayName,
            date: employmentView.effectiveFrom,
          }),
          signerRoleLabel: t('sign.signerRoleLabel'),
          navigate: (opts) => navigate(opts),
          attempt: handoffAttemptRef.current,
        });
        return { target, employmentId: employmentView.id };
      }

      const pdf = await client.hr.employee.contractPdf({
        employeeId: preview.employeeId,
        termsId: employmentView.id,
        includeSignTags: signEnabled,
      });
      downloadPdfBase64(pdf);
      return { target, employmentId: employmentView.id };
    },
    onSuccess: () => {
      onClose();
    },
  });

  const validation =
    preview && form
      ? evaluateLocalRenewalState(form, preview, orgCurrency, locale, initialSuggestedForm)
      : null;
  const busy = submitMutation.isPending;

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <SheetContent closeLabel={t('close')} className="sm:max-w-xl" data-testid="hr-contract-renewal-drawer">
        <SheetHeader>
          <SheetTitle>{tr('title')}</SheetTitle>
          <SheetDescription>
            {preview
              ? `${preview.displayName}${preview.jobTitle ? ` - ${preview.jobTitle}` : ''}`
              : tr('subtitle')}
          </SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4">
          {previewQ.isPending && <TableSkeleton columns={2} rows={3} />}
          {previewQ.error && <LoadError error={previewQ.error} refetch={previewQ.refetch} isFetching={previewQ.isFetching} />}

          {preview && form && validation && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                {HR_CONTRACT_RENEWAL_MODES.map((m) => (
                  <Button
                    key={m}
                    type="button"
                    size="sm"
                    variant={form.mode === m ? 'default' : 'outline'}
                    className={PHONE_TARGET}
                    disabled={busy || Boolean(createdEmployment)}
                    onClick={() => patchForm({ mode: m })}
                    data-testid={`hr-renewal-mode-${m}`}
                  >
                    {tr(`modes.${m}`)}
                  </Button>
                ))}
              </div>

              {preview.latestProbationReview && (
                <div className="rounded-md border bg-muted/20 p-3 text-xs space-y-1" data-testid="hr-renewal-probation-card">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{tr('probationSummaryTitle')}</span>
                    <Badge
                      variant={
                        preview.latestProbationReview.decision === 'pass'
                          ? 'success'
                          : preview.latestProbationReview.decision === 'extend'
                            ? 'warning'
                            : 'destructive'
                      }
                    >
                      {t(`probation.decisions.${preview.latestProbationReview.decision}`)}
                    </Badge>
                  </div>
                  <p className="text-subtle-foreground">
                    {f.date(preview.latestProbationReview.periodStart)} - {f.date(preview.latestProbationReview.periodEnd)}
                  </p>
                  {preview.latestProbationReview.reviewNote && (
                    <p className="text-foreground">{preview.latestProbationReview.reviewNote}</p>
                  )}
                </div>
              )}

              <Alert variant={preview.art20.mustConvertToIndefinite ? 'destructive' : 'default'} data-testid="hr-renewal-art20-banner">
                <AlertTitle>{tr('art20Title')}</AlertTitle>
                <AlertDescription>
                  {preview.art20.mustConvertToIndefinite
                    ? tr('art20MustIndefinite', { count: String(preview.art20.consecutiveFixedTermCount) })
                    : preview.art20.consecutiveFixedTermCount === 1
                      ? tr('art20SecondWarning')
                      : tr('art20FirstAllowed')}
                </AlertDescription>
              </Alert>

              {createdEmployment && (
                <Alert data-testid="hr-renewal-created-saved">
                  <AlertTitle>{tr('savedTermsTitle')}</AlertTitle>
                  <AlertDescription>{tr('savedTermsBody')}</AlertDescription>
                </Alert>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`${uid}-effective`}>{t('effectiveFrom')}</Label>
                  <Input
                    id={`${uid}-effective`}
                    type="date"
                    className={PHONE_TARGET}
                    disabled={busy || Boolean(createdEmployment)}
                    value={form.effectiveFrom}
                    onChange={(ev) => patchForm({ effectiveFrom: ev.target.value })}
                    data-testid="hr-renewal-effective-from"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${uid}-contract-type`}>{t('contractType')}</Label>
                  <NativeSelect
                    id={`${uid}-contract-type`}
                    className="[&_select]:max-md:min-h-11"
                    disabled={busy || Boolean(createdEmployment)}
                    value={form.contractType}
                    onChange={(ev) => patchForm({ contractType: ev.target.value as HrContractType })}
                    data-testid="hr-renewal-contract-type"
                  >
                    {HR_CONTRACT_TYPES.map((k) => (
                      <NativeSelectOption key={k} value={k}>
                        {k === 'none' ? tr('contractTypeUnderOneMonth') : t(`contracts.${k}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${uid}-contract-form`}>{t('contractForm')}</Label>
                  <NativeSelect
                    id={`${uid}-contract-form`}
                    className="[&_select]:max-md:min-h-11"
                    disabled={busy || Boolean(createdEmployment)}
                    value={form.contractForm}
                    onChange={(ev) => patchForm({ contractForm: ev.target.value as HrContractForm | '' })}
                    data-testid="hr-renewal-contract-form"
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
                  <Label htmlFor={`${uid}-region`}>{t('region')}</Label>
                  <NativeSelect
                    id={`${uid}-region`}
                    className="[&_select]:max-md:min-h-11"
                    disabled={busy || Boolean(createdEmployment)}
                    value={form.region}
                    onChange={(ev) => patchForm({ region: ev.target.value as HrRegion })}
                    data-testid="hr-renewal-region"
                  >
                    {HR_REGIONS.map((k) => (
                      <NativeSelectOption key={k} value={k}>
                        {t('regionOption', { region: k })}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                {form.contractType === 'fixed_term' && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor={`${uid}-term-months`}>{t('termMonths')}</Label>
                      <Input
                        id={`${uid}-term-months`}
                        inputMode="numeric"
                        maxLength={2}
                        className={PHONE_TARGET}
                        disabled={busy || Boolean(createdEmployment)}
                        value={form.termMonths}
                        onChange={(ev) => patchForm({ termMonths: ev.target.value.replace(/\D/g, '') })}
                        data-testid="hr-renewal-term-months"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`${uid}-contract-end`}>{t('contractEndOn')}</Label>
                      <Input
                        id={`${uid}-contract-end`}
                        type="date"
                        className={PHONE_TARGET}
                        disabled={busy || Boolean(createdEmployment)}
                        value={form.contractEndOn}
                        onChange={(ev) => patchForm({ contractEndOn: ev.target.value })}
                        data-testid="hr-renewal-contract-end"
                      />
                    </div>
                  </>
                )}

                {form.contractType === 'none' && (
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor={`${uid}-short-end`}>{t('contractEndOn')}</Label>
                    <Input
                      id={`${uid}-short-end`}
                      type="date"
                      className={PHONE_TARGET}
                      disabled={busy || Boolean(createdEmployment)}
                      value={form.contractEndOn}
                      onChange={(ev) => patchForm({ contractEndOn: ev.target.value })}
                      data-testid="hr-renewal-contract-end"
                    />
                  </div>
                )}

                <div className="space-y-1">
                  <Label htmlFor={`${uid}-pay-function`}>{t('payFunction')}</Label>
                  <NativeSelect
                    id={`${uid}-pay-function`}
                    className="[&_select]:max-md:min-h-11"
                    disabled={busy || Boolean(createdEmployment)}
                    value={form.payFunction}
                    onChange={(ev) => patchForm({ payFunction: ev.target.value as HrPayFunction })}
                  >
                    {HR_PAY_FUNCTIONS.map((k) => (
                      <NativeSelectOption key={k} value={k}>
                        {t(`payFunctions.${k}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`${uid}-pay-basis`}>{t('payBasis')}</Label>
                  <NativeSelect
                    id={`${uid}-pay-basis`}
                    className="[&_select]:max-md:min-h-11"
                    disabled={busy || Boolean(createdEmployment)}
                    value={form.payBasis}
                    onChange={(ev) => patchForm({ payBasis: ev.target.value as HrPayBasis })}
                    data-testid="hr-renewal-pay-basis"
                  >
                    {HR_PAY_BASES.map((k) => (
                      <NativeSelectOption key={k} value={k}>
                        {t(`payBases.${k}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                {(form.payBasis === 'monthly' || (form.baseWage.trim() !== '' && form.baseWage.trim() !== '0')) && (
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-base-wage`}>{t('baseWage', { currency: orgCurrency })}</Label>
                    <Input
                      id={`${uid}-base-wage`}
                      inputMode="decimal"
                      maxLength={24}
                      className={PHONE_TARGET}
                      disabled={busy || Boolean(createdEmployment)}
                      value={form.baseWage}
                      onChange={(ev) => patchForm({ baseWage: sanitizeHrMoneyInput(ev.target.value) })}
                      data-testid="hr-renewal-base-wage"
                    />
                  </div>
                )}

                {form.payBasis === 'hourly' && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor={`${uid}-hourly-rate`}>{t('hourlyRate', { currency: orgCurrency })}</Label>
                      <Input
                        id={`${uid}-hourly-rate`}
                        inputMode="decimal"
                        maxLength={24}
                        className={PHONE_TARGET}
                        disabled={busy || Boolean(createdEmployment)}
                        value={form.hourlyRate}
                        onChange={(ev) => patchForm({ hourlyRate: sanitizeHrMoneyInput(ev.target.value) })}
                        data-testid="hr-renewal-hourly-rate"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`${uid}-scheduled-hours`}>{t('scheduledHoursPerDay')}</Label>
                      <Input
                        id={`${uid}-scheduled-hours`}
                        inputMode="decimal"
                        maxLength={6}
                        className={PHONE_TARGET}
                        disabled={busy || Boolean(createdEmployment)}
                        value={form.scheduledHoursPerDay}
                        onChange={(ev) => patchForm({ scheduledHoursPerDay: ev.target.value.replace(/[^\d.]/g, '') })}
                      />
                    </div>
                  </>
                )}

                {form.payBasis === 'piece_rate' && (
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-piece-rate`}>{t('pieceRate', { currency: orgCurrency })}</Label>
                    <Input
                      id={`${uid}-piece-rate`}
                      inputMode="decimal"
                      maxLength={24}
                      className={PHONE_TARGET}
                      disabled={busy || Boolean(createdEmployment)}
                      value={form.pieceRate}
                      onChange={(ev) => patchForm({ pieceRate: sanitizeHrMoneyInput(ev.target.value) })}
                      data-testid="hr-renewal-piece-rate"
                    />
                  </div>
                )}

                <div className="space-y-1">
                  <Label htmlFor={`${uid}-tax-resident`}>{t('taxResidency')}</Label>
                  <NativeSelect
                    id={`${uid}-tax-resident`}
                    className="[&_select]:max-md:min-h-11"
                    disabled={busy || Boolean(createdEmployment)}
                    value={form.taxResident ? 'resident' : 'non_resident'}
                    onChange={(ev) => patchForm({ taxResident: ev.target.value === 'resident' })}
                  >
                    <NativeSelectOption value="resident">{t('taxResidencyOptions.resident')}</NativeSelectOption>
                    <NativeSelectOption value="non_resident">{t('taxResidencyOptions.non_resident')}</NativeSelectOption>
                  </NativeSelect>
                </div>
              </div>

              {preview.art20.mustConvertToIndefinite &&
                (form.contractType === 'fixed_term' || form.contractType === 'none') && (
                <div className="space-y-3 rounded-md border border-destructive/40 bg-destructive/5 p-3" data-testid="hr-renewal-art20-override-box">
                  <p className="text-xs font-medium text-destructive">{tr('art20BlockedHint')}</p>
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                    <Checkbox
                      checked={form.useArt20Exception}
                      disabled={busy || Boolean(createdEmployment)}
                      onCheckedChange={(checked) => patchForm({ useArt20Exception: Boolean(checked) })}
                      data-testid="hr-renewal-art20-override-toggle"
                    />
                    <span>{tr('art20OverrideCheckbox')}</span>
                  </label>
                  {form.useArt20Exception && (
                    <div className="space-y-2">
                      <div className="space-y-1">
                        <Label htmlFor={`${uid}-exception-code`}>{tr('exceptionCodeLabel')}</Label>
                        <NativeSelect
                          id={`${uid}-exception-code`}
                          className="[&_select]:max-md:min-h-11"
                          disabled={busy || Boolean(createdEmployment)}
                          value={form.art20ExceptionCode}
                          onChange={(ev) =>
                            patchForm({ art20ExceptionCode: ev.target.value as HrArt20ExceptionCode | '' })
                          }
                          data-testid="hr-renewal-exception-code"
                        >
                          <NativeSelectOption value="">{tr('exceptionCodeUnset')}</NativeSelectOption>
                          {HR_ART20_EXCEPTION_CODES.map((code) => (
                            <NativeSelectOption key={code} value={code}>
                              {tr(`exceptionCodes.${code}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`${uid}-exception-note`}>{tr('exceptionNoteLabel')}</Label>
                        <Textarea
                          id={`${uid}-exception-note`}
                          rows={2}
                          maxLength={500}
                          disabled={busy || Boolean(createdEmployment)}
                          placeholder={tr('exceptionNotePlaceholder')}
                          value={form.art20ExceptionNote}
                          onChange={(ev) => patchForm({ art20ExceptionNote: ev.target.value })}
                          data-testid="hr-renewal-exception-note"
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {(validation.effectiveNotNewer ||
                validation.scheduledHoursInvalid ||
                validation.wageInvalid ||
                validation.foreignMismatch ||
                validation.contractErrors.length > 0) && (
                <div className="space-y-1" role="alert" data-testid="hr-renewal-validation-errors">
                  {validation.effectiveNotNewer && <ErrorText>{tr('effectiveNotNewerError')}</ErrorText>}
                  {validation.scheduledHoursInvalid && <ErrorText>{t('scheduledHoursPerDayError')}</ErrorText>}
                  {validation.wageInvalid && <ErrorText>{tr('wageInvalidError')}</ErrorText>}
                  {validation.foreignMismatch && <ErrorText>{tr('foreignExceptionMismatchError')}</ErrorText>}
                  {validation.contractErrors.map((item, idx) => (
                    <ErrorText key={`${item.code}-${idx}`}>{t(`contractCheck.findings.${item.code}`)}</ErrorText>
                  ))}
                </div>
              )}

              {validation.contractWarnings.length > 0 && (
                <div className="space-y-1 text-xs text-warning" data-testid="hr-renewal-validation-warnings">
                  {validation.contractWarnings.map((item, idx) => (
                    <p key={`${item.code}-${idx}`}>{t(`contractCheck.findings.${item.code}`)}</p>
                  ))}
                </div>
              )}

              <div className="space-y-2 border-t pt-3" data-testid="hr-renewal-ly-section">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={lyMutation.isPending}
                    disabled={busy}
                    onClick={() => lyMutation.mutate()}
                    data-testid="hr-renewal-ly-check"
                  >
                    {tr('lyCheckBtn')}
                  </Button>
                  {lyCheck && (
                    <Badge
                      variant={lyCheck.readyToRenew ? 'success' : 'destructive'}
                      data-testid="hr-renewal-ly-readiness"
                    >
                      {lyCheck.readyToRenew ? tr('lyReady') : tr('lyBlocked')}
                    </Badge>
                  )}
                </div>
                {lyMutation.error && <ErrorText>{errorMessage(lyMutation.error)}</ErrorText>}
                {lyCheck && (
                  <div className="space-y-2 rounded-md border bg-muted/20 p-3 text-xs" data-testid="hr-renewal-ly-result">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">{tr(`art20Statuses.${lyCheck.art20Status}`)}</Badge>
                      <span className="text-subtle-foreground">
                        {t(`addendum.aiStates.${lyCheck.ai.reason}`)}
                      </span>
                    </div>
                    {lyCheck.lyNote && (
                      <p className="text-foreground" data-testid="hr-renewal-ly-note">
                        {lyCheck.lyNote}
                      </p>
                    )}
                    {lyCheck.findings.length > 0 && (
                      <ul className="list-disc space-y-1 pl-4 text-subtle-foreground">
                        {lyCheck.findings.map((finding, idx) => (
                          <li
                            key={`${finding.code}-${idx}`}
                            className={finding.severity === 'error' ? 'text-destructive' : undefined}
                          >
                            {finding.detail}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>

              {submitMutation.error && (
                <div role="alert" data-testid="hr-renewal-submit-error">
                  <ErrorText>{errorMessage(submitMutation.error)}</ErrorText>
                </div>
              )}
            </>
          )}
        </SheetBody>

        <SheetFooter>
          <Button
            type="button"
            variant="ghost"
            className={PHONE_TARGET}
            disabled={busy}
            onClick={onClose}
            data-testid="hr-renewal-cancel"
          >
            {t('cancel')}
          </Button>
          {preview && form && validation && (
            <>
              <Button
                type="button"
                variant={signEnabled ? 'outline' : 'default'}
                className={PHONE_TARGET}
                loading={busy && submitMutation.variables === 'pdf'}
                disabled={busy || (!createdEmployment && !validation.valid)}
                onClick={() => submitMutation.mutate('pdf')}
                data-testid="hr-renewal-submit-pdf"
              >
                {signEnabled ? tr('submitPdfOnly') : tr('submitPdfFallback')}
              </Button>
              {signEnabled && (
                <Button
                  type="button"
                  className={PHONE_TARGET}
                  loading={busy && submitMutation.variables === 'esign'}
                  disabled={busy || (!createdEmployment && !validation.valid)}
                  onClick={() => submitMutation.mutate('esign')}
                  data-testid="hr-renewal-submit-esign"
                >
                  {createdEmployment ? tr('retryEsign') : tr('submitEsign')}
                </Button>
              )}
            </>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
