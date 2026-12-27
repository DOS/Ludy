// SPDX-License-Identifier: AGPL-3.0-only
// "Tuyển dụng", the lightweight recruiting screen of the HR app (#3425, Part of #3403 Stage 3 slice 3b-2):
// job openings, candidate pipeline, calendar interview scheduling without candidate PII in calendar titles,
// 1-click hire to payroll employee + initial employment, R3 candidate erasure, and Ly pseudonymized screening brief.
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useLocation, useParams } from '@tanstack/react-router';
import { startTransition, useCallback, useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_CANDIDATE_PAGE_MAX,
  HR_CANDIDATE_SOURCE_CHANNELS,
  HR_CANDIDATE_SOURCES,
  HR_CANDIDATE_STAGES,
  HR_CANDIDATE_TRANSITION_STAGES,
  HR_CONTRACT_TYPES,
  HR_PAY_FUNCTIONS,
  HR_REGIONS,
  HR_SME_JD_TEMPLATES,
  isGlobalPack,
  localDateInTimeZone,
  resolveOrgTimezone,
  vietnamToday,
  type HrCandidateHireResult,
  type HrCandidateSource,
  type HrCandidateSourceChannel,
  type HrCandidateStage,
  type HrCandidateView,
  type HrContractType,
  type HrCvExtractDraft,
  type HrDepartmentView,
  type HrEmployeeSummary,
  type HrInterviewerOption,
  type HrJdDraftResult,
  type HrOpeningView,
  type HrPayFunction,
  type HrRecruitingBriefResult,
  type HrRecruitingOrgContext,
  type HrRecruitingPipelineCard,
  type HrRegion,
  type HrSmeJdRoleKey,
  type LegalEntity,
  type RecruitingPipelineFocusMode,
} from '@ludy/kernel-contract';
import { checkCandidateTransition } from '@ludy/l10n-vn';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import {
  handleOptimisticQueueError,
  isSameOrgContext,
  prepareOptimisticQueueMutation,
  useMountedRef,
} from '../components/hr/hr-optimistic-queue.ts';
import {
  HrCandidatePeekSheet,
  extractStageFilterFromQueryKey,
  prepareCandidateOptimisticUpdate,
  restoreCandidateOptimisticUpdate,
} from '../components/hr/hr-candidate-peek-sheet.tsx';
import {
  HrRecruitingLyStrip,
  HrRecruitingPipelineBoard,
  buildRecruitingPipelineSearchParams,
  resolveRecruitingPipelineUrlState,
  type RecruitingPipelineView,
} from '../components/hr/hr-recruiting-pipeline-board.tsx';
import { HrDataTableSkeleton } from '../components/hr/hr-skeletons.tsx';
import { CvIntakePanel, EngageInvitePanel, FunnelAnalyticsSection } from '../components/hr-recruiting-stage5d.tsx';
import {
  CandidateCvAndConsentSummary,
  InterviewScorecardsPanel,
  JobOffersPanel,
  PublicCareersLinkBar,
} from '../components/hr-recruiting-stage7f.tsx';
import {
  InterviewBookingLinksPanel,
  ReturningApplicantBadge,
  ReturningApplicantHistoryPanel,
} from '../components/hr-recruiting-stage9d.tsx';
import { HrPreboardingPanel } from '../components/hr-preboarding-panel.tsx';
import { CandidateEmailPanel } from '../components/hr-recruiting-stage12c.tsx';
import { CandidateScreenPanel } from '../components/hr-recruiting-stage14b.tsx';
import { HrRecruitingFollowUpPanel } from '../components/hr-recruiting-followup-panel.tsx';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { HrRecordMinutesPanel } from '../components/hr-record-minutes-panel.tsx';
import { HrHireHandoverPanel } from '../components/hr-hire-handover-panel.tsx';
import {
  HrHeadcountQuotaStrip,
  HrOpeningBudgetAdvisoryBanner,
} from '../components/hr-headcount-quota-strip.tsx';

export {
  CandidateCvAndConsentSummary,
  CandidateEmailPanel,
  CandidateScreenPanel,
  CvIntakePanel,
  EngageInvitePanel,
  FunnelAnalyticsSection,
  HrRecruitingFollowUpPanel,
  InterviewBookingLinksPanel,
  InterviewScorecardsPanel,
  JobOffersPanel,
  PublicCareersLinkBar,
  ReturningApplicantBadge,
  ReturningApplicantHistoryPanel,
};
import { DateInput, datesBlockSave } from '../components/date-input.tsx';
import { DataTable, Empty, ErrorText, MoneyText, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import type { Locale } from '../i18n/locale.ts';
import {
  formatHrCanonicalForLocale,
  normalizeHrCurrencyInput,
  sanitizeHrMoneyInput,
  useHrCurrency,
} from '../lib/hr-currency.ts';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { useListPeekNav } from '../lib/list-peek-nav.ts';
import { messengerObjectThreadPath } from '../lib/messenger.ts';

export { extractStageFilterFromQueryKey };
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';
const WAGE_RE = /^\d{1,16}(\.\d{1,2})?$/;
export const CANDIDATE_PAGE_SIZE = HR_CANDIDATE_PAGE_MAX;

const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

export function flattenCandidatePages(pages: ReadonlyArray<readonly HrCandidateView[]> | undefined): HrCandidateView[] {
  if (!pages || pages.length === 0) return [];
  const seen = new Set<string>();
  const out: HrCandidateView[] = [];
  for (const page of pages) {
    for (const row of page) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
    }
  }
  return out;
}

export function nextCandidateCursor(
  page: readonly HrCandidateView[],
  pageSize = CANDIDATE_PAGE_SIZE,
): string | undefined {
  if (page.length < pageSize) return undefined;
  return page.at(-1)?.id;
}

export function parseSkillsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export type HireFormDraft = {
  effectiveFrom: string;
  baseWage: string;
  contractType: HrContractType;
  region: HrRegion;
  payFunction: HrPayFunction;
  departmentId: string;
  jobTitle: string;
  termMonths: string;
  contractEndOn: string;
  allowDirectHire: boolean;
};

export type HireDraftField = keyof HireFormDraft;

export function buildHireDefaults(
  candidate: HrCandidateView,
  opening: HrOpeningView | null | undefined,
  localToday?: string,
) {
  return {
    effectiveFrom: candidate.plannedStartOn ?? localToday ?? vietnamToday(),
    baseWage: candidate.agreedWage ?? candidate.expectedWage ?? '',
    contractType: (opening?.contractType ?? 'indefinite') as HrContractType,
    region: (opening?.region ?? 'I') as HrRegion,
    payFunction: (opening?.payFunction ?? 'admin') as HrPayFunction,
    departmentId: opening?.departmentId ?? candidate.departmentId ?? '',
    jobTitle: opening?.title ?? candidate.openingTitle ?? '',
  };
}

export function mergeHireDraft(
  current: HireFormDraft,
  dirtyFields: ReadonlySet<HireDraftField>,
  nextDefaults: Omit<HireFormDraft, 'termMonths' | 'contractEndOn' | 'allowDirectHire'>,
): HireFormDraft {
  return {
    effectiveFrom: dirtyFields.has('effectiveFrom') ? current.effectiveFrom : nextDefaults.effectiveFrom,
    baseWage: dirtyFields.has('baseWage') ? current.baseWage : nextDefaults.baseWage,
    contractType: dirtyFields.has('contractType') ? current.contractType : nextDefaults.contractType,
    region: dirtyFields.has('region') ? current.region : nextDefaults.region,
    payFunction: dirtyFields.has('payFunction') ? current.payFunction : nextDefaults.payFunction,
    departmentId: dirtyFields.has('departmentId') ? current.departmentId : nextDefaults.departmentId,
    jobTitle: dirtyFields.has('jobTitle') ? current.jobTitle : nextDefaults.jobTitle,
    termMonths: current.termMonths,
    contractEndOn: current.contractEndOn,
    allowDirectHire: current.allowDirectHire,
  };
}

export function formatLocalDateTimeInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function OpeningForm({
  opening,
  departments,
  entities,
  orgSlug,
  isOwnerOrAdmin = false,
  isGlobalOrg = false,
  onClose,
}: {
  opening?: HrOpeningView;
  departments: readonly HrDepartmentView[];
  entities: readonly LegalEntity[];
  orgSlug?: string | null;
  isOwnerOrAdmin?: boolean;
  isGlobalOrg?: boolean;
  onClose: () => void;
}) {
  const t = useTranslations('hrRecruiting');
  const orgCurrency = useHrCurrency();
  const locale = useLocale();
  const uiLocale: Locale = locale === 'vi' ? 'vi' : 'en';
  const defaultEntityId = entities.find((e) => e.isDefault)?.id ?? entities[0]?.id ?? '';
  const [legalEntityId, setLegalEntityId] = useState(opening?.legalEntityId ?? '');
  const targetEntityId = legalEntityId || defaultEntityId;
  const entityDepartments = departments.filter((d) => d.archivedAt === null && (!targetEntityId || d.legalEntityId === targetEntityId));
  const initialDeptId = opening?.departmentId && entityDepartments.some((d) => d.id === opening.departmentId) ? opening.departmentId : '';

  const [title, setTitle] = useState(opening?.title ?? '');
  const [departmentId, setDepartmentId] = useState(initialDeptId);
  const [departmentName, setDepartmentName] = useState(opening?.departmentName ?? '');
  const [contractType, setContractType] = useState<HrContractType>(opening?.contractType ?? 'indefinite');
  const [region, setRegion] = useState<HrRegion>(opening?.region ?? 'I');
  const [payFunction, setPayFunction] = useState<HrPayFunction>(opening?.payFunction ?? 'admin');
  const [payFunctionManual, setPayFunctionManual] = useState(false);
  const [budgetMinWage, setBudgetMinWage] = useState(() =>
    formatHrCanonicalForLocale(opening?.budgetMinWage, uiLocale, orgCurrency),
  );
  const [budgetMaxWage, setBudgetMaxWage] = useState(() =>
    formatHrCanonicalForLocale(opening?.budgetMaxWage, uiLocale, orgCurrency),
  );
  const [skillsText, setSkillsText] = useState(opening ? opening.requiredSkills.join(', ') : '');
  const [publicEnabled, setPublicEnabled] = useState(opening?.publicEnabled ?? false);
  const [workLocation, setWorkLocation] = useState(opening?.workLocation ?? '');
  const [publicDescription, setPublicDescription] = useState(opening?.publicDescription ?? '');
  const [jdProposal, setJdProposal] = useState<HrJdDraftResult | null>(null);
  const [selectedTemplateKey, setSelectedTemplateKey] = useState<HrSmeJdRoleKey | ''>('');
  const jdDraftSeqRef = useRef(0);

  useEffect(() => () => {
    jdDraftSeqRef.current += 1;
  }, []);

  const appliedTemplate = selectedTemplateKey
    ? HR_SME_JD_TEMPLATES.find((tpl) => tpl.roleKey === selectedTemplateKey) ?? null
    : null;

  const parsedMinWage = budgetMinWage.trim() === '' ? '' : normalizeHrCurrencyInput(budgetMinWage, orgCurrency, uiLocale, 2);
  const parsedMaxWage = budgetMaxWage.trim() === '' ? '' : normalizeHrCurrencyInput(budgetMaxWage, orgCurrency, uiLocale, 2);
  const minOk = budgetMinWage.trim() === '' || (parsedMinWage !== '' && WAGE_RE.test(parsedMinWage));
  const maxOk = budgetMaxWage.trim() === '' || (parsedMaxWage !== '' && WAGE_RE.test(parsedMaxWage));
  const canSave = title.trim().length > 0 && minOk && maxOk;

  const draftJd = useMutation({
    mutationFn: async () => {
      const reqId = (jdDraftSeqRef.current += 1);
      try {
        const res = await client.hr.recruiting.jdDraft({
          ...(opening ? { openingId: opening.id } : {}),
          title: title.trim(),
          departmentName: departmentName.trim() || null,
          contractType,
          region,
          workLocation: workLocation.trim() || null,
          requiredSkills: parseSkillsInput(skillsText),
          lang: locale === 'en' ? 'en' : 'vi',
        });
        return { reqId, res };
      } catch (err) {
        if (reqId !== jdDraftSeqRef.current) {
          return { reqId, res: null };
        }
        throw err;
      }
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: ({ reqId, res }, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (reqId !== jdDraftSeqRef.current || !res) return;
      setJdProposal(res);
      setPublicDescription(res.fullText);
      toast(t('toast.jdDraftReady'), 'success');
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const applySmeTemplate = (roleKey: HrSmeJdRoleKey | '') => {
    jdDraftSeqRef.current += 1;
    draftJd.reset();
    setSelectedTemplateKey(roleKey);
    if (!roleKey) return;
    const tpl = HR_SME_JD_TEMPLATES.find((item) => item.roleKey === roleKey);
    if (!tpl) return;
    const localized = locale === 'en' ? tpl.en : tpl.vi;
    setTitle(localized.title);
    setPublicDescription(localized.description);
    setContractType(tpl.contractType);
    setPayFunction(tpl.payFunction);
    setPayFunctionManual(true);
    setBudgetMinWage(tpl.suggestedMinWage);
    setBudgetMaxWage(tpl.suggestedMaxWage);
    setSkillsText(localized.requiredSkills.join(', '));
    setJdProposal(null);
  };

  const closeForm = () => {
    jdDraftSeqRef.current += 1;
    draftJd.reset();
    onClose();
  };

  const save = useMutation({
    mutationFn: () => {
      const skills = parseSkillsInput(skillsText);
      const cleanDeptName = departmentName.trim() || null;
      const minVal = parsedMinWage || null;
      const maxVal = parsedMaxWage || null;
      const cleanLocation = workLocation.trim() || null;
      const cleanPublicDesc = publicDescription.trim() || null;
      if (opening) {
        return client.hr.recruiting.openings.edit({
          openingId: opening.id,
          departmentId: departmentId || null,
          title: title.trim(),
          departmentName: cleanDeptName,
          contractType,
          region,
          payFunction,
          budgetMinWage: minVal,
          budgetMaxWage: maxVal,
          requiredSkills: skills,
          publicEnabled,
          workLocation: cleanLocation,
          publicDescription: cleanPublicDesc,
        });
      }
      return client.hr.recruiting.openings.add({
        ...(targetEntityId ? { legalEntityId: targetEntityId } : {}),
        ...(departmentId ? { departmentId } : {}),
        title: title.trim(),
        ...(cleanDeptName ? { departmentName: cleanDeptName } : {}),
        contractType,
        region,
        payFunction,
        ...(minVal ? { budgetMinWage: minVal } : {}),
        ...(maxVal ? { budgetMaxWage: maxVal } : {}),
        requiredSkills: skills,
        publicEnabled,
        ...(cleanLocation ? { workLocation: cleanLocation } : {}),
        ...(cleanPublicDesc ? { publicDescription: cleanPublicDesc } : {}),
      });
    },
    onMutate: () => ({
      startedOrg: getCurrentOrg(),
      wasEditing: Boolean(opening),
    }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(
        context?.wasEditing ? t('toast.openingUpdated') : t('toast.openingCreated'),
        'success',
      );
      await refresh();
      closeForm();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  return (
    <Card className="mb-6 block p-4" data-testid="hr-opening-form">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-base font-medium text-foreground">{opening ? t('openingForm.editTitle') : t('openingForm.newTitle')}</h2>
        <Button variant="ghost" size="sm" className="max-md:min-w-11" onClick={closeForm}>
          {t('close')}
        </Button>
      </div>
      <div className="mb-4 space-y-2 rounded-md bg-muted/30 p-3" data-testid="hr-opening-sme-template-box">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor="hr-open-sme-template" className="text-xs font-medium text-foreground">
            {t('smeTemplates.pickerLabel')}
          </Label>
          {appliedTemplate && <Badge variant="secondary">{t('smeTemplates.appliedBadge')}</Badge>}
        </div>
        <NativeSelect
          id="hr-open-sme-template"
          className="min-h-11 [&_select]:min-h-11"
          value={selectedTemplateKey}
          onChange={(e) => applySmeTemplate(e.target.value as HrSmeJdRoleKey | '')}
          data-testid="hr-opening-sme-template-select"
        >
          <NativeSelectOption value="">{t('smeTemplates.pickerPlaceholder')}</NativeSelectOption>
          {HR_SME_JD_TEMPLATES.map((tpl) => {
            const localized = locale === 'en' ? tpl.en : tpl.vi;
            return (
              <NativeSelectOption key={tpl.roleKey} value={tpl.roleKey}>
                {localized.title}
              </NativeSelectOption>
            );
          })}
        </NativeSelect>
        {appliedTemplate && (
          <div className="space-y-1 text-xs text-muted-foreground" data-testid="hr-opening-sme-template-criteria">
            <p className="font-medium text-foreground">{t('smeTemplates.criteriaTitle')}</p>
            <ul className="list-disc space-y-0.5 pl-5">
              {(locale === 'en' ? appliedTemplate.en : appliedTemplate.vi).evaluationCriteria.map((criterion) => (
                <li key={criterion}>{criterion}</li>
              ))}
            </ul>
            {!isGlobalOrg && (
              <p className="text-muted-foreground">
                {t('smeTemplates.probationTierHint', {
                  tier: t(`smeTemplates.probationTiers.${appliedTemplate.probationRoleTier}`),
                })}
              </p>
            )}
          </div>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {!opening && entities.length > 1 && (
          <div className="space-y-1">
            <Label htmlFor="hr-open-entity">{t('fields.legalEntity')}</Label>
            <NativeSelect
              id="hr-open-entity"
              value={targetEntityId}
              onChange={(e) => {
                setLegalEntityId(e.target.value);
                setDepartmentId('');
              }}
            >
              {entities.map((e) => (
                <NativeSelectOption key={e.id} value={e.id}>
                  {e.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="hr-open-title">{t('fields.openingTitle')}</Label>
          <Input id="hr-open-title" maxLength={160} value={title} onChange={(e) => setTitle(e.target.value)} data-testid="hr-opening-title" />
        </div>
        {entityDepartments.length > 0 && (
          <div className="space-y-1">
            <Label htmlFor="hr-open-dept-id">{t('fields.department')}</Label>
            <NativeSelect
              id="hr-open-dept-id"
              value={departmentId}
              onChange={(e) => {
                const nextId = e.target.value;
                setDepartmentId(nextId);
                const chosen = entityDepartments.find((d) => d.id === nextId);
                if (chosen) {
                  setDepartmentName(chosen.name);
                  if (!payFunctionManual) setPayFunction(chosen.payFunction);
                }
              }}
            >
              <NativeSelectOption value="">{t('fields.noDepartment')}</NativeSelectOption>
              {entityDepartments.map((d) => (
                <NativeSelectOption key={d.id} value={d.id}>
                  {d.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="hr-open-dept-name">{t('fields.departmentName')}</Label>
          <Input id="hr-open-dept-name" maxLength={120} value={departmentName} onChange={(e) => setDepartmentName(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-open-contract">{t('fields.contractType')}</Label>
          <NativeSelect id="hr-open-contract" value={contractType} onChange={(e) => setContractType(e.target.value as HrContractType)}>
            {HR_CONTRACT_TYPES.map((ct) => (
              <NativeSelectOption key={ct} value={ct}>
                {t(`contracts.${ct}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        {!isGlobalOrg && (
          <div className="space-y-1">
            <Label htmlFor="hr-open-region">{t('fields.region')}</Label>
            <NativeSelect id="hr-open-region" value={region} onChange={(e) => setRegion(e.target.value as HrRegion)}>
              {HR_REGIONS.map((r) => (
                <NativeSelectOption key={r} value={r}>
                  {t('regionOption', { region: r })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="hr-open-payfn">{t('fields.payFunction')}</Label>
          <NativeSelect
            id="hr-open-payfn"
            value={payFunction}
            onChange={(e) => {
              setPayFunctionManual(true);
              setPayFunction(e.target.value as HrPayFunction);
            }}
          >
            {HR_PAY_FUNCTIONS.map((pf) => (
              <NativeSelectOption key={pf} value={pf}>
                {t(`payFunctions.${pf}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-open-min">{t('fields.budgetMin', { currency: orgCurrency })}</Label>
          <Input id="hr-open-min" inputMode="decimal" value={budgetMinWage} onChange={(e) => setBudgetMinWage(sanitizeHrMoneyInput(e.target.value))} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-open-max">{t('fields.budgetMax', { currency: orgCurrency })}</Label>
          <Input id="hr-open-max" inputMode="decimal" value={budgetMaxWage} onChange={(e) => setBudgetMaxWage(sanitizeHrMoneyInput(e.target.value))} />
        </div>
        <div className="space-y-1 sm:col-span-2 lg:col-span-3">
          <Label htmlFor="hr-open-skills">{t('fields.requiredSkills')}</Label>
          <Input id="hr-open-skills" value={skillsText} onChange={(e) => setSkillsText(e.target.value)} placeholder={t('skillsPlaceholder')} />
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="hr-open-location">{t('stage7f.workLocationLabel')}</Label>
          <Input
            id="hr-open-location"
            maxLength={200}
            className="max-md:min-h-11"
            value={workLocation}
            onChange={(e) => setWorkLocation(e.target.value)}
            placeholder={t('stage7f.workLocationPlaceholder')}
            data-testid="hr-opening-work-location"
          />
        </div>
        <div className="flex items-end">
          <label
            htmlFor="hr-open-public-enabled"
            className="flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
          >
            <Checkbox
              id="hr-open-public-enabled"
              checked={publicEnabled}
              onCheckedChange={(checked) => setPublicEnabled(Boolean(checked))}
              data-testid="hr-opening-public-enabled"
            />
            <span>{t('stage7f.publicEnabledLabel', { slug: orgSlug || 'doanh-nghiep' })}</span>
          </label>
        </div>
        <div className="space-y-2 sm:col-span-2 lg:col-span-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Label htmlFor="hr-open-public-desc">{t('stage7f.publicDescriptionLabel')}</Label>
              {jdProposal && <Badge variant="proposal">{t('stage7f.jdDraftProposalBadge')}</Badge>}
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              disabled={title.trim().length === 0}
              loading={draftJd.isPending}
              onClick={() => draftJd.mutate()}
              data-testid="hr-opening-ly-jd-draft"
            >
              {t('stage7f.jdDraftButton')}
            </Button>
          </div>
          {jdProposal && (
            <div className="rounded-md border border-dashed border-proposal/70 bg-proposal/10 p-2.5 text-xs">
              <p className="font-medium text-foreground">{t('stage7f.jdDraftNotice')}</p>
              <p className="mt-0.5 text-muted-foreground">{t(`stage7f.jdDraftAiStatus.${jdProposal.ai.reason}`)}</p>
            </div>
          )}
          <Textarea
            id="hr-open-public-desc"
            rows={4}
            maxLength={6000}
            value={publicDescription}
            onChange={(e) => setPublicDescription(e.target.value)}
            placeholder={t('stage7f.publicDescriptionPlaceholder')}
            data-testid="hr-opening-public-description"
          />
          {draftJd.error && <ErrorText>{errorMessage(draftJd.error)}</ErrorText>}
        </div>
      </div>
      {!opening && (
        <HrOpeningBudgetAdvisoryBanner
          isOwnerOrAdmin={isOwnerOrAdmin}
          legalEntityId={targetEntityId || undefined}
          departmentId={departmentId || null}
          proposedMonthlyGrossVnd={parsedMaxWage || parsedMinWage || null}
          region={region}
        />
      )}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      <div className="mt-4 flex gap-2">
        <Button className="max-md:min-w-11" loading={save.isPending} disabled={!canSave} onClick={() => save.mutate()} data-testid="hr-opening-save">
          {t('save')}
        </Button>
        <Button variant="ghost" className="max-md:min-w-11" onClick={closeForm}>
          {t('cancel')}
        </Button>
      </div>
    </Card>
  );
}

export function sourceForChannel(channel: HrCandidateSourceChannel): HrCandidateSource {
  switch (channel) {
    case 'topcv':
    case 'linkedin':
    case 'vietnamworks':
    case 'itviec':
    case 'careerviet':
      return 'job_board';
    case 'careers_site':
    case 'direct':
      return 'direct';
    case 'zalo_oa':
    case 'facebook':
    case 'referral':
    case 'other':
      return channel;
  }
}

function defaultChannelForSource(source: HrCandidateSource): HrCandidateSourceChannel | '' {
  switch (source) {
    case 'zalo_oa':
    case 'facebook':
    case 'referral':
    case 'other':
      return source;
    case 'direct':
    case 'job_board':
      return '';
  }
}

export function CandidateForm({
  candidate,
  cvDraft,
  openings,
  defaultOpeningId,
  embedded = false,
  onClose,
}: {
  candidate?: HrCandidateView;
  cvDraft?: HrCvExtractDraft;
  openings: readonly HrOpeningView[];
  defaultOpeningId?: string;
  embedded?: boolean;
  onClose: () => void;
}) {
  const t = useTranslations('hrRecruiting');
  const orgCurrency = useHrCurrency();
  const candLocale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const openOptions = openings.filter((o) => o.status === 'open' || o.id === candidate?.openingId);
  const [openingId, setOpeningId] = useState(
    candidate ? (candidate.openingId ?? '') : cvDraft ? (cvDraft.openingId ?? '') : (defaultOpeningId ?? ''),
  );
  const [source, setSource] = useState<HrCandidateSource>(candidate?.source ?? cvDraft?.suggestedSource ?? 'direct');
  const [sourceChannel, setSourceChannel] = useState<HrCandidateSourceChannel | ''>(
    candidate?.sourceChannel ?? cvDraft?.suggestedSourceChannel ?? '',
  );
  const [referredByEmployeeId, setReferredByEmployeeId] = useState(candidate?.referredByEmployeeId ?? '');
  const employeesQuery = useQuery({
    ...orpc.hr.payroll.employees.list.queryOptions({ input: { includeEnded: false } }),
    ...ONCE,
  });
  const activeEmployees: readonly HrEmployeeSummary[] = employeesQuery.data ?? [];
  const [displayName, setDisplayName] = useState(candidate?.displayName ?? cvDraft?.displayName ?? '');
  const [email, setEmail] = useState(candidate?.email ?? cvDraft?.email ?? '');
  const [phone, setPhone] = useState(candidate?.phone ?? cvDraft?.phone ?? '');
  const [yearsExperience, setYearsExperience] = useState(
    candidate?.yearsExperience !== null && candidate?.yearsExperience !== undefined
      ? String(candidate.yearsExperience)
      : cvDraft?.yearsExperience !== null && cvDraft?.yearsExperience !== undefined
        ? String(cvDraft.yearsExperience)
        : '',
  );
  const [skillsText, setSkillsText] = useState(
    candidate ? candidate.matchedSkills.join(', ') : cvDraft ? cvDraft.matchedSkills.join(', ') : '',
  );
  const [expectedWage, setExpectedWage] = useState(() =>
    formatHrCanonicalForLocale(candidate?.expectedWage, candLocale, orgCurrency),
  );
  const [agreedWage, setAgreedWage] = useState(() =>
    formatHrCanonicalForLocale(candidate?.agreedWage, candLocale, orgCurrency),
  );
  const [plannedStartOn, setPlannedStartOn] = useState(candidate?.plannedStartOn ?? '');
  const [notes, setNotes] = useState(candidate?.notes ?? cvDraft?.notes ?? '');
  const [aiSummaryText, setAiSummaryText] = useState(cvDraft?.aiSummary ?? '');

  const parsedExpected = expectedWage.trim() === '' ? '' : normalizeHrCurrencyInput(expectedWage, orgCurrency, candLocale, 2);
  const parsedAgreed = agreedWage.trim() === '' ? '' : normalizeHrCurrencyInput(agreedWage, orgCurrency, candLocale, 2);
  const expectedOk = expectedWage.trim() === '' || (parsedExpected !== '' && WAGE_RE.test(parsedExpected));
  const agreedOk = agreedWage.trim() === '' || (parsedAgreed !== '' && WAGE_RE.test(parsedAgreed));
  const yearsNum = yearsExperience.trim() === '' ? null : Number(yearsExperience.trim());
  const yearsOk = yearsNum === null || (Number.isInteger(yearsNum) && yearsNum >= 0 && yearsNum <= 80);
  const canSave = displayName.trim().length > 0 && expectedOk && agreedOk && yearsOk;

  const save = useMutation({
    mutationFn: () => {
      const skills = parseSkillsInput(skillsText);
      const cleanEmail = email.trim() || null;
      const cleanPhone = phone.trim() || null;
      const cleanExpected = parsedExpected || null;
      const cleanAgreed = parsedAgreed || null;
      const cleanStart = plannedStartOn.trim() || null;
      const cleanNotes = notes.trim() || null;
      const cleanReferrer = referredByEmployeeId.trim() || null;
      const effectiveSource: HrCandidateSource = cleanReferrer ? 'referral' : source;
      const cleanChannel: HrCandidateSourceChannel | null = cleanReferrer
        ? 'referral'
        : sourceChannel && sourceForChannel(sourceChannel) === effectiveSource
          ? sourceChannel
          : null;
      if (candidate) {
        return client.hr.recruiting.candidates.edit({
          candidateId: candidate.id,
          openingId: openingId || null,
          source: effectiveSource,
          sourceChannel: cleanChannel,
          referredByEmployeeId: cleanReferrer,
          displayName: displayName.trim(),
          email: cleanEmail,
          phone: cleanPhone,
          yearsExperience: yearsNum,
          matchedSkills: skills,
          expectedWage: cleanExpected,
          agreedWage: cleanAgreed,
          plannedStartOn: cleanStart,
          notes: cleanNotes,
        });
      }
      return client.hr.recruiting.candidates.add({
        ...(openingId ? { openingId } : {}),
        source: effectiveSource,
        ...(cleanChannel ? { sourceChannel: cleanChannel } : {}),
        ...(cleanReferrer ? { referredByEmployeeId: cleanReferrer } : {}),
        displayName: displayName.trim(),
        ...(cleanEmail ? { email: cleanEmail } : {}),
        ...(cleanPhone ? { phone: cleanPhone } : {}),
        ...(yearsNum !== null ? { yearsExperience: yearsNum } : {}),
        matchedSkills: skills,
        ...(cleanExpected ? { expectedWage: cleanExpected } : {}),
        ...(cleanAgreed ? { agreedWage: cleanAgreed } : {}),
        ...(cleanStart ? { plannedStartOn: cleanStart } : {}),
        ...(cleanNotes ? { notes: cleanNotes } : {}),
      });
    },
    onMutate: () => ({
      startedOrg: getCurrentOrg(),
      wasEditing: Boolean(candidate),
    }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(
        context?.wasEditing ? t('toast.candidateUpdated') : t('toast.candidateCreated'),
        'success',
      );
      await refresh();
      onClose();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const formContent = (
    <div data-date-block>
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-medium text-foreground">{candidate ? t('candidateForm.editTitle') : t('candidateForm.newTitle')}</h2>
          {cvDraft && <Badge variant="proposal">{t('cvExtract.proposalBadge')}</Badge>}
        </div>
        <Button variant="ghost" size="sm" className="max-md:min-w-11" onClick={onClose}>
          {t('close')}
        </Button>
      </div>
      {cvDraft && (
        <div className="mb-3 rounded-md border border-dashed border-proposal/70 bg-proposal/10 p-3 text-xs" data-testid="hr-cv-proposal-banner">
          <p className="font-medium text-foreground">{t('cvExtract.proposalNotice')}</p>
          <p className="mt-1 text-muted-foreground">{t(`cvExtract.status.${cvDraft.ai.reason}`)}</p>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="hr-cand-name">{t('fields.candidateName')}</Label>
          <Input id="hr-cand-name" maxLength={200} value={displayName} onChange={(e) => setDisplayName(e.target.value)} data-testid="hr-candidate-name" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-cand-opening">{t('fields.opening')}</Label>
          <NativeSelect id="hr-cand-opening" value={openingId} onChange={(e) => setOpeningId(e.target.value)}>
            <NativeSelectOption value="">{t('fields.noOpening')}</NativeSelectOption>
            {openOptions.map((o) => (
              <NativeSelectOption key={o.id} value={o.id}>
                {o.title}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-cand-source">{t('sourceLabel')}</Label>
          <NativeSelect
            id="hr-cand-source"
            className="max-md:[&_select]:min-h-11"
            value={source}
            onChange={(e) => {
              const nextSource = e.target.value as HrCandidateSource;
              setSource(nextSource);
              if (sourceChannel && sourceForChannel(sourceChannel) !== nextSource) {
                setSourceChannel(defaultChannelForSource(nextSource));
              }
            }}
            data-testid="hr-candidate-source"
          >
            {HR_CANDIDATE_SOURCES.map((src) => (
              <NativeSelectOption key={src} value={src}>
                {t(`sources.${src}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-cand-source-channel">{t('channelLabel')}</Label>
          <NativeSelect
            id="hr-cand-source-channel"
            className="max-md:[&_select]:min-h-11"
            value={sourceChannel}
            onChange={(e) => {
              const nextChannel = e.target.value as HrCandidateSourceChannel | '';
              setSourceChannel(nextChannel);
              if (nextChannel) {
                setSource(sourceForChannel(nextChannel));
              }
            }}
            data-testid="hr-candidate-source-channel"
          >
            <NativeSelectOption value="">{t('noChannel')}</NativeSelectOption>
            {HR_CANDIDATE_SOURCE_CHANNELS.map((ch) => (
              <NativeSelectOption key={ch} value={ch}>
                {t(`channels.${ch}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        {(source === 'referral' || Boolean(referredByEmployeeId) || activeEmployees.length > 0) && (
          <div className="space-y-1">
            <Label htmlFor="hr-cand-referrer">{t('stage7f.referrerLabel')}</Label>
            <NativeSelect
              id="hr-cand-referrer"
              className="max-md:[&_select]:min-h-11"
              value={referredByEmployeeId}
              onChange={(e) => {
                const nextRef = e.target.value;
                setReferredByEmployeeId(nextRef);
                if (nextRef) {
                  setSource('referral');
                  setSourceChannel('referral');
                }
              }}
              data-testid="hr-candidate-referrer"
            >
              <NativeSelectOption value="">{t('stage7f.noReferrer')}</NativeSelectOption>
              {activeEmployees.map((emp) => (
                <NativeSelectOption key={emp.id} value={emp.id}>
                  {emp.displayName}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="hr-cand-email">{t('fields.email')}</Label>
          <Input id="hr-cand-email" type="email" maxLength={320} value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-cand-phone">{t('fields.phone')}</Label>
          <Input id="hr-cand-phone" maxLength={40} value={phone} onChange={(e) => setPhone(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-cand-exp">{t('fields.yearsExperience')}</Label>
          <Input id="hr-cand-exp" inputMode="numeric" value={yearsExperience} onChange={(e) => setYearsExperience(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-cand-expected">{t('fields.expectedWage', { currency: orgCurrency })}</Label>
          <Input id="hr-cand-expected" inputMode="decimal" value={expectedWage} onChange={(e) => setExpectedWage(sanitizeHrMoneyInput(e.target.value))} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-cand-agreed">{t('fields.agreedWage', { currency: orgCurrency })}</Label>
          <Input id="hr-cand-agreed" inputMode="decimal" value={agreedWage} onChange={(e) => setAgreedWage(sanitizeHrMoneyInput(e.target.value))} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-cand-start">{t('fields.plannedStartOn')}</Label>
          <DateInput id="hr-cand-start" value={plannedStartOn} onChange={(v) => setPlannedStartOn(v)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-cand-skills">{t('fields.matchedSkills')}</Label>
          <Input id="hr-cand-skills" value={skillsText} onChange={(e) => setSkillsText(e.target.value)} placeholder={t('skillsPlaceholder')} />
        </div>
        <div className="space-y-1 sm:col-span-2 lg:col-span-3">
          <Label htmlFor="hr-cand-notes">{t('fields.notes')}</Label>
          <Textarea id="hr-cand-notes" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        {!candidate && cvDraft?.aiSummary && (
          <div
            className="space-y-2 rounded-md border border-dashed border-proposal/70 bg-proposal/10 p-3 text-xs sm:col-span-2 lg:col-span-3"
            data-testid="hr-cv-ai-summary-proposal"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Label htmlFor="hr-cand-ai-summary" className="text-xs font-medium text-foreground">
                  {t('cvExtract.aiSummaryLabel')}
                </Label>
                <Badge variant="proposal">{t('cvExtract.proposalBadge')}</Badge>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                onClick={() => {
                  const cleaned = aiSummaryText.trim();
                  if (!cleaned) return;
                  setNotes((prev) => (prev.trim() ? `${prev.trim()}\n${cleaned}`.slice(0, 2000) : cleaned.slice(0, 2000)));
                }}
                data-testid="hr-cv-ai-summary-copy"
              >
                {t('cvExtract.aiSummaryCopyButton')}
              </Button>
            </div>
            <p className="text-muted-foreground">{t('cvExtract.aiSummaryHint')}</p>
            <Textarea
              id="hr-cand-ai-summary"
              rows={2}
              maxLength={600}
              value={aiSummaryText}
              onChange={(e) => setAiSummaryText(e.target.value)}
              data-testid="hr-cv-ai-summary-input"
            />
          </div>
        )}
      </div>
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      <div className="mt-4 flex gap-2">
        <Button className="max-md:min-w-11" loading={save.isPending} disabled={!canSave} onClick={(ev) => { if (!datesBlockSave(ev.currentTarget)) save.mutate(); }} data-testid="hr-candidate-save">
          {t('save')}
        </Button>
        <Button variant="ghost" className="max-md:min-w-11" onClick={onClose}>
          {t('cancel')}
        </Button>
      </div>
    </div>
  );

  if (embedded) {
    return (
      <div className="mb-4 rounded-md bg-muted/30 p-4" data-testid="hr-candidate-form">
        {formContent}
      </div>
    );
  }

  return (
    <Card className="mb-6 block p-4" data-testid="hr-candidate-form">
      {formContent}
    </Card>
  );
}

export function RecruitingBriefPanel({
  candidateId,
  candidateVersion = '',
}: {
  candidateId: string;
  candidateVersion?: string;
}) {
  const t = useTranslations('hrRecruiting');
  const locale = useLocale();
  const lang = locale === 'en' ? 'en' : 'vi';
  const [includeNotes, setIncludeNotes] = useState(false);
  const versionKey = `${candidateId}:${lang}:${includeNotes ? 'notes' : 'no-notes'}:${candidateVersion}`;
  const currentVersionRef = useRef(versionKey);
  currentVersionRef.current = versionKey;
  const [briefState, setBriefState] = useState<{ key: string; result: HrRecruitingBriefResult } | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const ask = useMutation({
    mutationFn: async (args: { requestedKey: string; sendNotes: boolean; startedOrg: string | null }) => {
      const result = await client.hr.recruiting.brief({ candidateId, lang, includeNotes: args.sendNotes });
      return { requestedKey: args.requestedKey, result };
    },
    onSuccess: ({ requestedKey, result }, args) => {
      if (args.startedOrg !== getCurrentOrg()) return;
      if (requestedKey !== currentVersionRef.current) return;
      setErrorKey(null);
      setBriefState({ key: requestedKey, result });
      toast(t('toast.lyBriefReady'), 'success');
    },
    onError: (err, { requestedKey, startedOrg }) => {
      if (startedOrg !== getCurrentOrg()) return;
      if (requestedKey === currentVersionRef.current) {
        setErrorKey(requestedKey);
        toast(t('toast.actionFailed', { message: errorMessage(err) }), 'error');
      }
    },
  });

  const brief = briefState?.key === versionKey ? briefState.result : null;
  const showError = Boolean(ask.error) && errorKey === versionKey;

  return (
    <section className="mt-4 border-t pt-4" data-testid="hr-recruiting-ly-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{t('ly.title')}</h3>
          <p className="text-xs text-muted-foreground">{t('ly.subtitle')}</p>
        </div>
        <Button
          size="sm"
          variant="outline"
          loading={ask.isPending}
          onClick={() => ask.mutate({ requestedKey: versionKey, sendNotes: includeNotes, startedOrg: getCurrentOrg() })}
          data-testid="hr-recruiting-ly-brief"
        >
          {t('ly.run')}
        </Button>
      </div>
      <label className="mt-2 flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground" data-testid="hr-recruiting-ly-include-notes-label">
        <Checkbox
          checked={includeNotes}
          onCheckedChange={(checked) => setIncludeNotes(Boolean(checked))}
          data-testid="hr-recruiting-ly-include-notes"
        />
        <span>{t('ly.includeNotes')}</span>
      </label>
      {showError && ask.error && <ErrorText>{errorMessage(ask.error)}</ErrorText>}
      {brief && (
        <div className="mt-3 space-y-2 rounded-md bg-muted/30 p-3 text-sm" data-testid="hr-recruiting-ly-result">
          <div className="flex flex-wrap gap-2">
            <Badge variant="outline">{t(`ly.wageComparisons.${brief.readiness.wageComparison}`)}</Badge>
            <Badge variant="secondary">
              {t('ly.skillsProgress', {
                matched: String(brief.readiness.skillsMatchedCount),
                required: String(brief.readiness.skillsRequiredCount),
              })}
            </Badge>
            {brief.readiness.flags.map((flag) => (
              <Badge key={flag} variant="secondary">
                {t(`ly.flags.${flag}`)}
              </Badge>
            ))}
          </div>
          <p className="text-foreground">{brief.summary}</p>
          <p className="text-xs text-muted-foreground">{t(`ly.aiStatus.${brief.ai.reason}`)}</p>
          {brief.strengths.length > 0 && (
            <div>
              <p className="text-xs font-medium text-foreground">{t('ly.strengths')}</p>
              <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
                {brief.strengths.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </div>
          )}
          {brief.risks.length > 0 && (
            <div>
              <p className="text-xs font-medium text-foreground">{t('ly.risks')}</p>
              <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
                {brief.risks.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
          )}
          {brief.interviewQuestions.length > 0 && (
            <div>
              <p className="text-xs font-medium text-foreground">{t('ly.questions')}</p>
              <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
                {brief.interviewQuestions.map((q) => (
                  <li key={q}>{q}</li>
                ))}
              </ul>
            </div>
          )}
          {brief.returningDelta && (
            <div className="mt-2 rounded-md bg-background/70 p-2.5 text-xs" data-testid="hr-recruiting-ly-returning-delta">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium text-foreground">{t('stage9d.lyDeltaTitle')}</p>
                <Badge variant="outline">{t('stage9d.humanDecisionBadge')}</Badge>
              </div>
              <p className="mt-1 text-foreground">{brief.returningDelta.deltaSummary}</p>
              {brief.returningDelta.newSkills.length > 0 && (
                <p className="mt-1 text-muted-foreground">
                  {t('stage9d.lyDeltaNewSkills', { skills: brief.returningDelta.newSkills.join(', ') })}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function resolveDefaultInterviewerId(
  candidate: Pick<HrCandidateView, 'interviewerUserId'>,
  interviewers: readonly HrInterviewerOption[],
  meUserId: string | null | undefined,
): string {
  if (
    candidate.interviewerUserId &&
    (interviewers.length === 0 || interviewers.some((i) => i.userId === candidate.interviewerUserId))
  ) {
    return candidate.interviewerUserId;
  }
  if (meUserId && (interviewers.length === 0 || interviewers.some((i) => i.userId === meUserId))) {
    return meUserId;
  }
  return interviewers[0]?.userId ?? '';
}

export function buildInterviewSlotsInput(args: {
  candidate: Pick<HrCandidateView, 'interviewEventId' | 'interviewerUserId'>;
  interviewerUserId: string;
  durationMinutes: number;
  maxSlots?: number;
}) {
  const sameInterviewerAsCurrent =
    Boolean(args.candidate.interviewEventId) &&
    Boolean(args.candidate.interviewerUserId) &&
    args.interviewerUserId === args.candidate.interviewerUserId;
  return {
    ...(args.interviewerUserId ? { interviewerUserId: args.interviewerUserId } : {}),
    durationMinutes: args.durationMinutes,
    maxSlots: args.maxSlots ?? 8,
    ...(sameInterviewerAsCurrent && args.candidate.interviewEventId
      ? { exceptEventId: args.candidate.interviewEventId }
      : {}),
  };
}

export function InterviewSchedulePanel({
  candidate,
  initialOpen = false,
  initialConfirmCancel = false,
}: {
  candidate: HrCandidateView;
  initialOpen?: boolean;
  initialConfirmCancel?: boolean;
}) {
  const t = useTranslations('hrRecruiting');
  const f = useFormat();
  const [open, setOpen] = useState(initialOpen);
  const [confirmCancel, setConfirmCancel] = useState(initialConfirmCancel);
  const [selectedInterviewer, setSelectedInterviewer] = useState('');
  const [durationMinutes, setDurationMinutes] = useState(45);
  const [customStart, setCustomStart] = useState(candidate.interviewStartsAt ? formatLocalDateTimeInput(candidate.interviewStartsAt) : '');
  const [customDuration, setCustomDuration] = useState(45);

  const meQuery = useQuery({
    ...orpc.me.get.queryOptions(),
    enabled: open,
    ...ONCE,
  });
  const interviewersQuery = useQuery({
    ...orpc.hr.recruiting.interviewers.list.queryOptions(),
    enabled: open,
    ...ONCE,
  });

  const interviewers = interviewersQuery.data ?? [];
  const defaultInterviewerId = resolveDefaultInterviewerId(candidate, interviewers, meQuery.data?.userId);
  const activeInterviewerId =
    selectedInterviewer && (interviewers.length === 0 || interviewers.some((i) => i.userId === selectedInterviewer))
      ? selectedInterviewer
      : defaultInterviewerId;
  const waitingForMeDefault = !selectedInterviewer && !candidate.interviewerUserId && meQuery.isPending;
  const slotsReady = !interviewersQuery.isPending && !waitingForMeDefault;

  const slotsQuery = useQuery({
    ...orpc.hr.recruiting.interviewSlots.queryOptions({
      input: buildInterviewSlotsInput({
        candidate,
        interviewerUserId: activeInterviewerId,
        durationMinutes,
        maxSlots: 8,
      }),
    }),
    enabled: open && slotsReady,
    ...ONCE,
  });

  const schedule = useMutation({
    mutationFn: (slot: { startsAt: string; endsAt: string; mode: 'slot' | 'custom' }) =>
      client.hr.recruiting.candidates.scheduleInterview({
        candidateId: candidate.id,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        ...(activeInterviewerId ? { interviewerUserId: activeInterviewerId } : {}),
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _slot, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.interviewScheduled'), 'success');
      await refresh();
      setOpen(false);
    },
    onError: (err, _slot, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const cancelInterview = useMutation({
    mutationFn: () => client.hr.recruiting.candidates.cancelInterview({ candidateId: candidate.id }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setConfirmCancel(false);
      setOpen(false);
      toast(t('toast.interviewCancelled'), 'success');
      await refresh();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const canSchedule = candidate.stage !== 'hired' && candidate.stage !== 'rejected' && candidate.erasedAt === null;
  const hasActiveInterview = candidate.interviewEventId !== null && candidate.interviewStartsAt !== null;

  return (
    <section className="mt-4 border-t pt-4" data-testid="hr-interview-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{t('interview.title')}</h3>
          <p className="text-xs text-muted-foreground">
            {candidate.interviewStartsAt ? t('interview.current', { at: f.dateTime(candidate.interviewStartsAt) }) : t('interview.none')}
          </p>
          {candidate.interviewStartsAt && (candidate.interviewerName || candidate.interviewerUserId) && (
            <p className="text-xs text-muted-foreground" data-testid="hr-interview-interviewer">
              {candidate.interviewerName
                ? t('interview.assignedTo', { name: candidate.interviewerName })
                : t('interview.formerInterviewer')}
            </p>
          )}
        </div>
        {canSchedule && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              aria-expanded={open}
              onClick={() => {
                setConfirmCancel(false);
                setOpen((v) => !v);
              }}
              data-testid="hr-interview-toggle"
            >
              {candidate.interviewStartsAt ? t('interview.reschedule') : t('interview.pickSlot')}
            </Button>
            {hasActiveInterview && !confirmCancel && (
              <Button
                size="sm"
                variant="outline"
                className="min-h-11 text-destructive hover:text-destructive"
                aria-expanded={confirmCancel}
                onClick={() => {
                  setOpen(false);
                  setConfirmCancel(true);
                }}
                data-testid="hr-interview-cancel-ask"
              >
                {t('interview.cancelAction')}
              </Button>
            )}
          </div>
        )}
      </div>
      {canSchedule && hasActiveInterview && confirmCancel && (
        <div className="mt-3 space-y-2 rounded-md bg-destructive/10 p-3" data-testid="hr-interview-cancel-confirm-box">
          <p className="text-sm text-foreground">{t('interview.cancelConfirmText')}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="destructive"
              className="min-h-11"
              loading={cancelInterview.isPending}
              disabled={cancelInterview.isPending || schedule.isPending}
              onClick={() => cancelInterview.mutate()}
              data-testid="hr-interview-cancel-confirm"
            >
              {t('interview.cancelConfirmButton')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="min-h-11"
              disabled={cancelInterview.isPending}
              onClick={() => setConfirmCancel(false)}
              data-testid="hr-interview-cancel-keep"
            >
              {t('interview.cancelKeep')}
            </Button>
          </div>
          {cancelInterview.error && <ErrorText>{errorMessage(cancelInterview.error)}</ErrorText>}
        </div>
      )}
      {open && canSchedule && (
        <div className="mt-3 space-y-3 rounded-md bg-muted/30 p-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor="hr-slot-interviewer">{t('interview.interviewer')}</Label>
              <NativeSelect
                id="hr-slot-interviewer"
                className="max-md:[&_select]:min-h-11"
                value={activeInterviewerId}
                onChange={(e) => setSelectedInterviewer(e.target.value)}
                data-testid="hr-interview-interviewer-select"
              >
                {interviewers.length === 0 ? (
                  <NativeSelectOption value={activeInterviewerId}>
                    {candidate.interviewerName ?? t('interview.defaultSelfInterviewer')}
                  </NativeSelectOption>
                ) : (
                  interviewers.map((person) => (
                    <NativeSelectOption key={person.userId} value={person.userId}>
                      {`${person.displayName} (${t(`interview.roles.${person.role}`)})`}
                    </NativeSelectOption>
                  ))
                )}
              </NativeSelect>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor="hr-slot-duration">{t('interview.duration')}</Label>
              <NativeSelect
                id="hr-slot-duration"
                className="max-md:[&_select]:min-h-11"
                value={String(durationMinutes)}
                onChange={(e) => setDurationMinutes(Number(e.target.value))}
              >
                {[30, 45, 60, 90].map((m) => (
                  <NativeSelectOption key={m} value={String(m)}>
                    {t('interview.minutes', { count: String(m) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>
          {interviewersQuery.error && <ErrorText>{errorMessage(interviewersQuery.error)}</ErrorText>}
          {slotsQuery.data && !slotsQuery.data.hoursSaved && (
            <Alert>{t('interview.defaultHoursNote', { tz: slotsQuery.data.timeZone })}</Alert>
          )}
          {!slotsReady || slotsQuery.isPending ? (
            <div
              className="flex flex-wrap gap-2"
              aria-busy="true"
              data-testid="hr-interview-slots-skeleton"
            >
              <span className="sr-only">{t('loading')}</span>
              {Array.from({ length: 4 }, (_, idx) => (
                <Skeleton key={idx} className="h-8 w-32 rounded-md" />
              ))}
            </div>
          ) : slotsQuery.error ? (
            <ErrorText>{errorMessage(slotsQuery.error)}</ErrorText>
          ) : (slotsQuery.data?.slots.length ?? 0) === 0 ? (
            <p className="text-xs text-muted-foreground">{t('interview.noSlots')}</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {slotsQuery.data?.slots.map((s) => (
                <Button
                  key={s.startIso}
                  size="sm"
                  variant="secondary"
                  loading={
                    schedule.isPending &&
                    schedule.variables?.mode === 'slot' &&
                    schedule.variables?.startsAt === s.startIso
                  }
                  disabled={schedule.isPending || cancelInterview.isPending}
                  onClick={() => schedule.mutate({ startsAt: s.startIso, endsAt: s.endIso, mode: 'slot' })}
                  data-testid="hr-interview-slot"
                >
                  {f.dateTime(s.startIso)}
                </Button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-end gap-2 border-t pt-2">
            <div className="space-y-1">
              <Label htmlFor="hr-slot-custom">{t('interview.customStart')}</Label>
              <Input
                id="hr-slot-custom"
                type="datetime-local"
                className="max-md:min-h-11"
                value={customStart}
                onChange={(e) => setCustomStart(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-slot-custom-dur">{t('interview.duration')}</Label>
              <Input
                id="hr-slot-custom-dur"
                type="number"
                min={15}
                max={240}
                className="w-24 max-md:min-h-11"
                value={customDuration}
                onChange={(e) => setCustomDuration(Number(e.target.value))}
              />
            </div>
            <Button
              size="sm"
              loading={schedule.isPending && schedule.variables?.mode === 'custom'}
              disabled={
                !customStart ||
                customDuration < 15 ||
                customDuration > 240 ||
                schedule.isPending ||
                cancelInterview.isPending
              }
              onClick={() => {
                const startMs = new Date(customStart).getTime();
                if (!Number.isFinite(startMs)) return;
                schedule.mutate({
                  startsAt: new Date(startMs).toISOString(),
                  endsAt: new Date(startMs + customDuration * 60_000).toISOString(),
                  mode: 'custom',
                });
              }}
            >
              {t('interview.bookCustom')}
            </Button>
          </div>
          {schedule.error && <ErrorText>{errorMessage(schedule.error)}</ErrorText>}
        </div>
      )}
    </section>
  );
}

export function HireCandidatePanel({
  candidate,
  opening,
  departments,
  isGlobalOrg = false,
  localToday,
  onHired,
}: {
  candidate: HrCandidateView;
  opening: HrOpeningView | null | undefined;
  departments: readonly HrDepartmentView[];
  isGlobalOrg?: boolean;
  localToday?: string | undefined;
  onHired?: ((result: HrCandidateHireResult) => void) | undefined;
}) {
  const t = useTranslations('hrRecruiting');
  const orgCurrency = useHrCurrency();
  const hireLocale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const canHireState = candidate.stage !== 'hired' && candidate.stage !== 'rejected' && candidate.erasedAt === null;
  const hirePreviewQuery = useQuery({
    ...orpc.hr.recruiting.candidates.hirePreview.queryOptions({
      input: { candidateId: candidate.id },
    }),
    enabled: canHireState,
    ...ONCE,
  });
  const preview = hirePreviewQuery.data ?? null;

  const entityDepartments = departments.filter((d) => d.archivedAt === null && d.legalEntityId === candidate.legalEntityId);
  const rawDefaults = buildHireDefaults(candidate, opening, localToday);
  const matchedDeptName = preview?.acceptedOffer?.departmentName?.trim().toLowerCase();
  const matchedOfferDeptId = matchedDeptName
    ? (entityDepartments.find((d) => d.name.trim().toLowerCase() === matchedDeptName)?.id ?? '')
    : '';
  const defaultDepartmentId = entityDepartments.some((d) => d.id === rawDefaults.departmentId)
    ? rawDefaults.departmentId
    : matchedOfferDeptId;
  const effectiveDefaultFrom =
    preview?.acceptedOffer?.startOn ?? preview?.preboarding?.expectedStartDate ?? rawDefaults.effectiveFrom;
  const effectiveDefaultWage = formatHrCanonicalForLocale(
    preview?.acceptedOffer?.offeredBaseWage ?? rawDefaults.baseWage,
    hireLocale,
    orgCurrency,
  );
  const effectiveDefaultContractType = preview?.acceptedOffer?.contractType ?? rawDefaults.contractType;
  const effectiveDefaultJobTitle = preview?.acceptedOffer?.jobTitle ?? rawDefaults.jobTitle;
  const initialDraft: HireFormDraft = {
    ...rawDefaults,
    effectiveFrom: effectiveDefaultFrom,
    baseWage: effectiveDefaultWage,
    contractType: effectiveDefaultContractType,
    jobTitle: effectiveDefaultJobTitle,
    departmentId: defaultDepartmentId,
    termMonths: '',
    contractEndOn: '',
    allowDirectHire: false,
  };

  const candidateIdRef = useRef(candidate.id);
  const dirtyRef = useRef(new Set<HireDraftField>());
  const dirtyProbationRef = useRef(new Set<'probationWage' | 'probationEndOn'>());
  const [draft, setDraft] = useState<HireFormDraft>(initialDraft);
  const [syncPreboarding, setSyncPreboarding] = useState(true);
  const [probationWage, setProbationWage] = useState(() =>
    formatHrCanonicalForLocale(preview?.acceptedOffer?.probationWage, hireLocale, orgCurrency),
  );
  const [probationEndOn, setProbationEndOn] = useState(preview?.acceptedOffer?.suggestedProbationEndOn ?? '');

  useEffect(() => {
    const nextDefaults = {
      effectiveFrom: effectiveDefaultFrom,
      baseWage: effectiveDefaultWage,
      contractType: effectiveDefaultContractType,
      region: rawDefaults.region,
      payFunction: rawDefaults.payFunction,
      departmentId: defaultDepartmentId,
      jobTitle: effectiveDefaultJobTitle,
    };
    const nextProbationWage = formatHrCanonicalForLocale(
      preview?.acceptedOffer?.probationWage,
      hireLocale,
      orgCurrency,
    );
    const nextProbationEndOn = preview?.acceptedOffer?.suggestedProbationEndOn ?? '';
    if (candidateIdRef.current !== candidate.id) {
      candidateIdRef.current = candidate.id;
      dirtyRef.current.clear();
      dirtyProbationRef.current.clear();
      setSyncPreboarding(true);
      setProbationWage(nextProbationWage);
      setProbationEndOn(nextProbationEndOn);
      setDraft({ ...nextDefaults, termMonths: '', contractEndOn: '', allowDirectHire: false });
      return;
    }
    setDraft((prev) => mergeHireDraft(prev, dirtyRef.current, nextDefaults));
    if (!dirtyProbationRef.current.has('probationWage')) {
      setProbationWage(nextProbationWage);
    }
    if (!dirtyProbationRef.current.has('probationEndOn')) {
      setProbationEndOn(nextProbationEndOn);
    }
  }, [
    candidate.id,
    candidate.openingId,
    effectiveDefaultFrom,
    effectiveDefaultWage,
    effectiveDefaultContractType,
    rawDefaults.region,
    rawDefaults.payFunction,
    defaultDepartmentId,
    effectiveDefaultJobTitle,
    preview?.acceptedOffer?.probationWage,
    preview?.acceptedOffer?.suggestedProbationEndOn,
    hireLocale,
    orgCurrency,
  ]);

  const updateField = <K extends HireDraftField>(field: K, value: HireFormDraft[K]) => {
    dirtyRef.current.add(field);
    setDraft((prev) => ({ ...prev, [field]: value }));
  };

  const needsOverride = candidate.stage !== 'offer' && candidate.stage !== 'hired';
  const trimmedTermMonths = draft.termMonths.trim();
  const parsedTermMonths = trimmedTermMonths === '' ? null : Number(trimmedTermMonths);
  const termMonthsValid =
    parsedTermMonths === null || (Number.isInteger(parsedTermMonths) && parsedTermMonths >= 1 && parsedTermMonths <= 36);
  const fixedTermMissing = draft.contractType === 'fixed_term' && parsedTermMonths === null && draft.contractEndOn === '';
  const fixedTermEndBeforeStart =
    draft.contractType === 'fixed_term' && draft.contractEndOn !== '' && draft.effectiveFrom !== '' && draft.contractEndOn < draft.effectiveFrom;
  const fixedTermValid = draft.contractType !== 'fixed_term' || (termMonthsValid && !fixedTermMissing && !fixedTermEndBeforeStart);
  const trimmedProbationWage = probationWage.trim();
  const trimmedProbationEndOn = probationEndOn.trim();
  const parsedHireBaseWage = normalizeHrCurrencyInput(draft.baseWage, orgCurrency, hireLocale, 2);
  const parsedHireProbationWage =
    trimmedProbationWage === ''
      ? ''
      : normalizeHrCurrencyInput(trimmedProbationWage, orgCurrency, hireLocale, 2);
  const probationWageValid =
    trimmedProbationWage === '' || (parsedHireProbationWage !== '' && WAGE_RE.test(parsedHireProbationWage));

  const hire = useMutation({
    mutationFn: () => {
      const includeProbation = draft.contractType !== 'none';
      const hasProbationTerms = includeProbation && (parsedHireProbationWage !== '' || trimmedProbationEndOn !== '');
      return client.hr.recruiting.candidates.hire({
        candidateId: candidate.id,
        effectiveFrom: draft.effectiveFrom,
        baseWage: parsedHireBaseWage,
        contractType: draft.contractType,
        region: draft.region,
        payFunction: draft.payFunction,
        ...(draft.contractType === 'fixed_term' && parsedTermMonths !== null ? { termMonths: parsedTermMonths } : {}),
        ...(draft.contractType === 'fixed_term' && draft.contractEndOn ? { contractEndOn: draft.contractEndOn } : {}),
        ...(draft.departmentId ? { departmentId: draft.departmentId } : { departmentId: null }),
        ...(draft.jobTitle.trim() ? { jobTitle: draft.jobTitle.trim() } : { jobTitle: null }),
        ...(includeProbation && parsedHireProbationWage !== ''
          ? { probationWage: parsedHireProbationWage }
          : includeProbation && dirtyProbationRef.current.has('probationWage')
            ? { probationWage: null }
            : {}),
        ...(includeProbation && trimmedProbationEndOn !== ''
          ? { probationEndOn: trimmedProbationEndOn }
          : includeProbation && dirtyProbationRef.current.has('probationEndOn')
            ? { probationEndOn: null }
            : {}),
        ...(hasProbationTerms ? { probationRoleTier: 'college_or_above' as const } : {}),
        syncOfferTerms: true,
        syncPreboarding,
        allowDirectHire: draft.allowDirectHire,
      });
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.candidateHired'), 'success');
      onHired?.(res);
      await refresh();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  if (candidate.stage === 'hired' && candidate.hiredEmployeeId) {
    return (
      <section className="mt-4 border-t pt-4" data-testid="hr-hire-done">
        <Alert>{t('hire.completed', { employeeId: candidate.hiredEmployeeId })}</Alert>
      </section>
    );
  }
  if (candidate.stage === 'rejected' || candidate.erasedAt !== null) return null;

  const canSubmit =
    draft.effectiveFrom.trim() !== '' &&
    parsedHireBaseWage !== '' &&
    WAGE_RE.test(parsedHireBaseWage) &&
    probationWageValid &&
    fixedTermValid &&
    (!needsOverride || draft.allowDirectHire);
  const hasHandoverSync = Boolean(preview?.acceptedOffer || (preview?.preboarding && syncPreboarding));

  return (
    <section className="mt-4 border-t pt-4" data-testid="hr-hire-panel" data-date-block>
      <h3 className="mb-2 text-sm font-medium text-foreground">{t('hire.title')}</h3>
      <HrHireHandoverPanel
        preview={preview}
        isLoading={hirePreviewQuery.isPending}
        syncPreboarding={syncPreboarding}
        onSyncPreboardingChange={setSyncPreboarding}
        isGlobalOrg={isGlobalOrg}
      />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="hr-hire-date">{t('fields.plannedStartOn')}</Label>
          <DateInput id="hr-hire-date" value={draft.effectiveFrom} onChange={(v) => updateField('effectiveFrom', v)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-hire-wage">{t('fields.agreedWage', { currency: orgCurrency })}</Label>
          <Input id="hr-hire-wage" inputMode="decimal" value={draft.baseWage} onChange={(e) => updateField('baseWage', sanitizeHrMoneyInput(e.target.value))} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-hire-title">{t('fields.jobTitle')}</Label>
          <Input id="hr-hire-title" maxLength={160} value={draft.jobTitle} onChange={(e) => updateField('jobTitle', e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-hire-contract">{t('fields.contractType')}</Label>
          <NativeSelect id="hr-hire-contract" value={draft.contractType} onChange={(e) => updateField('contractType', e.target.value as HrContractType)}>
            {HR_CONTRACT_TYPES.map((ct) => (
              <NativeSelectOption key={ct} value={ct}>
                {t(`contracts.${ct}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        {draft.contractType === 'fixed_term' && (
          <>
            <div className="space-y-1">
              <Label htmlFor="hr-hire-term-months">{t('fields.termMonths')}</Label>
              <Input
                id="hr-hire-term-months"
                data-testid="hr-hire-term-months"
                inputMode="numeric"
                value={draft.termMonths}
                onChange={(e) => updateField('termMonths', e.target.value.replace(/\D/g, ''))}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-hire-contract-end">{t('fields.contractEndOn')}</Label>
              <DateInput
                id="hr-hire-contract-end"
                data-testid="hr-hire-contract-end"
                value={draft.contractEndOn}
                onChange={(v) => updateField('contractEndOn', v)}
              />
            </div>
          </>
        )}
        {!isGlobalOrg && (
          <div className="space-y-1">
            <Label htmlFor="hr-hire-region">{t('fields.region')}</Label>
            <NativeSelect id="hr-hire-region" value={draft.region} onChange={(e) => updateField('region', e.target.value as HrRegion)}>
              {HR_REGIONS.map((r) => (
                <NativeSelectOption key={r} value={r}>
                  {t('regionOption', { region: r })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="hr-hire-payfn">{t('fields.payFunction')}</Label>
          <NativeSelect id="hr-hire-payfn" value={draft.payFunction} onChange={(e) => updateField('payFunction', e.target.value as HrPayFunction)}>
            {HR_PAY_FUNCTIONS.map((pf) => (
              <NativeSelectOption key={pf} value={pf}>
                {t(`payFunctions.${pf}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        {entityDepartments.length > 0 && (
          <div className="space-y-1">
            <Label htmlFor="hr-hire-dept">{t('fields.department')}</Label>
            <NativeSelect id="hr-hire-dept" value={draft.departmentId} onChange={(e) => updateField('departmentId', e.target.value)}>
              <NativeSelectOption value="">{t('fields.noDepartment')}</NativeSelectOption>
              {entityDepartments.map((d) => (
                <NativeSelectOption key={d.id} value={d.id}>
                  {d.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        {draft.contractType !== 'none' && (
          <>
            <div className="space-y-1">
              <Label htmlFor="hr-hire-probation-wage">{t('fields.probationWage', { currency: orgCurrency })}</Label>
              <Input
                id="hr-hire-probation-wage"
                data-testid="hr-hire-probation-wage"
                inputMode="numeric"
                className="tabular-nums"
                value={probationWage}
                onChange={(e) => {
                  dirtyProbationRef.current.add('probationWage');
                  setProbationWage(e.target.value);
                }}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-hire-probation-end">{t('fields.probationEndOn')}</Label>
              <DateInput
                id="hr-hire-probation-end"
                data-testid="hr-hire-probation-end"
                value={probationEndOn}
                onChange={(v) => {
                  dirtyProbationRef.current.add('probationEndOn');
                  setProbationEndOn(v);
                }}
              />
            </div>
          </>
        )}
      </div>
      {draft.contractType === 'fixed_term' && !termMonthsValid && <ErrorText>{t('hire.fixedTermRangeError')}</ErrorText>}
      {fixedTermEndBeforeStart && <ErrorText>{t('hire.fixedTermEndBeforeStart')}</ErrorText>}
      {fixedTermMissing && (
        <p className="mt-2 text-xs text-muted-foreground" data-testid="hr-hire-fixed-term-hint">
          {t('hire.fixedTermHint')}
        </p>
      )}
      {needsOverride && (
        <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <Checkbox
            checked={draft.allowDirectHire}
            onCheckedChange={(checked) => updateField('allowDirectHire', Boolean(checked))}
          />
          {t('hire.allowDirect')}
        </label>
      )}
      {hire.error && <ErrorText>{errorMessage(hire.error)}</ErrorText>}
      <div className="mt-3">
        <Button
          className="max-md:min-h-11"
          loading={hire.isPending}
          disabled={!canSubmit}
          onClick={(ev) => {
            if (!datesBlockSave(ev.currentTarget)) hire.mutate();
          }}
          data-testid="hr-candidate-hire"
        >
          {hasHandoverSync ? t('hireHandover.submitSync') : t('hire.submit')}
        </Button>
      </div>
    </section>
  );
}

export function CandidateDetailPanel({
  candidate,
  openings,
  departments,
  owner,
  isGlobalOrg = false,
  localToday,
  onClose,
}: {
  candidate: HrCandidateView;
  openings: readonly HrOpeningView[];
  departments: readonly HrDepartmentView[];
  owner: boolean;
  isGlobalOrg?: boolean;
  localToday?: string | undefined;
  onClose: () => void;
}) {
  const t = useTranslations('hrRecruiting');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const mountedRef = useMountedRef();
  const [editing, setEditing] = useState(false);
  const [confirmErase, setConfirmErase] = useState(false);
  const [latestBookingPath, setLatestBookingPath] = useState<string | null>(null);
  const [optimisticPatch, setOptimisticPatch] = useState<{
    candidateId: string;
    fromStage?: HrCandidateStage;
    patch: Partial<HrCandidateView>;
  } | null>(null);
  const activeCandidate: HrCandidateView =
    optimisticPatch && optimisticPatch.candidateId === candidate.id
      ? { ...candidate, ...optimisticPatch.patch }
      : candidate;
  const opening = openings.find((o) => o.id === activeCandidate.openingId) ?? null;
  const interviewersQuery = useQuery({
    ...orpc.hr.recruiting.interviewers.list.queryOptions(),
    ...ONCE,
  });

  const move = useMutation({
    mutationFn: (toStage: (typeof HR_CANDIDATE_TRANSITION_STAGES)[number]) =>
      client.hr.recruiting.candidates.moveStage({
        candidateId: candidate.id,
        toStage,
        ...(candidate.stage === 'rejected' ? { allowReopen: true } : {}),
      }),
    onMutate: async (toStage) => {
      const fromStage = candidate.stage;
      const ctx = await prepareCandidateOptimisticUpdate({
        candidate,
        nextStage: toStage,
        updateRow: (row) => ({ ...row, stage: toStage }),
      });
      if (mountedRef.current && (!ctx || ctx.startedOrg === getCurrentOrg())) {
        setOptimisticPatch({ candidateId: candidate.id, fromStage, patch: { stage: toStage } });
      }
      return ctx;
    },
    onError: (err, _toStage, context) => {
      const sameOrg = restoreCandidateOptimisticUpdate(context);
      if (!sameOrg) return;
      if (mountedRef.current) setOptimisticPatch(null);
      toast(t('toast.rollbackFailed', { message: errorMessage(err) }), 'error');
    },
    onSuccess: (_res, _toStage, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.candidateStageMoved'), 'success');
    },
    onSettled: async (_res, _err, _toStage, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      await refresh();
      if (mountedRef.current && (!context || context.startedOrg === getCurrentOrg())) {
        setOptimisticPatch(null);
      }
    },
  });

  const erase = useMutation({
    mutationFn: () => client.hr.recruiting.candidates.erase({ candidateId: candidate.id }),
    onMutate: async () => {
      const nowIso = new Date().toISOString();
      const ctx = await prepareCandidateOptimisticUpdate({
        candidate,
        updateRow: (row) => ({ ...row, erasedAt: nowIso }),
      });
      if (mountedRef.current && (!ctx || ctx.startedOrg === getCurrentOrg())) {
        setOptimisticPatch({ candidateId: candidate.id, patch: { erasedAt: nowIso } });
      }
      return ctx;
    },
    onError: (err, _vars, context) => {
      const sameOrg = restoreCandidateOptimisticUpdate(context);
      if (!sameOrg) return;
      if (mountedRef.current) setOptimisticPatch(null);
      if (!isStepUpRequired(err)) {
        toast(t('toast.rollbackFailed', { message: errorMessage(err) }), 'error');
      }
    },
    onSuccess: (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (mountedRef.current) setConfirmErase(false);
      toast(t('toast.candidateErased'), 'success');
    },
    onSettled: async (_res, _err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      await refresh();
      if (mountedRef.current && (!context || context.startedOrg === getCurrentOrg())) {
        setOptimisticPatch(null);
      }
    },
  });

  const showNotErased = activeCandidate.erasedAt === null || erase.isPending;
  const showErasedBanner = activeCandidate.erasedAt !== null && !erase.isPending;
  const transitionBaseStage =
    move.isPending && optimisticPatch?.candidateId === candidate.id && optimisticPatch.fromStage
      ? optimisticPatch.fromStage
      : activeCandidate.stage;
  const canErase =
    owner &&
    showNotErased &&
    !move.isPending &&
    (activeCandidate.stage === 'hired' || activeCandidate.stage === 'rejected');

  return (
    <Card className="mb-6 block p-4" data-testid="hr-candidate-detail">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{activeCandidate.displayName}</h2>
            <Badge variant="outline">{t(`stages.${activeCandidate.stage}`)}</Badge>
            <ReturningApplicantBadge count={activeCandidate.returningCount} />
          </div>
          <p className="text-xs text-muted-foreground">
            {activeCandidate.openingTitle ?? t('fields.noOpening')}
            {activeCandidate.departmentName ? ` (${activeCandidate.departmentName})` : ''}
          </p>
        </div>
        <div className="flex gap-2">
          {activeCandidate.stage !== 'hired' && showNotErased && (
            <Button size="sm" variant="outline" className="max-md:min-w-11" aria-expanded={editing} onClick={() => setEditing((v) => !v)}>
              {t('edit')}
            </Button>
          )}
          <Button size="sm" variant="ghost" className="max-md:min-w-11" onClick={onClose}>
            {t('close')}
          </Button>
        </div>
      </div>

      {editing && showNotErased && (
        <div className="mt-4">
          <CandidateForm candidate={activeCandidate} openings={openings} embedded onClose={() => setEditing(false)} />
        </div>
      )}

      <dl className="mt-4 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <dt className="text-xs text-muted-foreground">{t('fields.email')}</dt>
          <dd>{activeCandidate.email ?? '-'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('fields.phone')}</dt>
          <dd>{activeCandidate.phone ?? '-'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('fields.yearsExperience')}</dt>
          <dd>{activeCandidate.yearsExperience !== null ? String(activeCandidate.yearsExperience) : '-'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('fields.expectedWage', { currency: orgCurrency })}</dt>
          <dd className="tabular-nums">{activeCandidate.expectedWage ? f.money(activeCandidate.expectedWage) : '-'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('fields.agreedWage', { currency: orgCurrency })}</dt>
          <dd className="tabular-nums">{activeCandidate.agreedWage ? f.money(activeCandidate.agreedWage) : '-'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('sourceLabel')}</dt>
          <dd>{t(`sources.${activeCandidate.source}`)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('channelLabel')}</dt>
          <dd>{activeCandidate.sourceChannel ? t(`channels.${activeCandidate.sourceChannel}`) : '-'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('fields.plannedStartOn')}</dt>
          <dd>{activeCandidate.plannedStartOn ? f.date(activeCandidate.plannedStartOn) : '-'}</dd>
        </div>
        {activeCandidate.hiredAt && (
          <div>
            <dt className="text-xs text-muted-foreground">{t('stages.hired')}</dt>
            <dd>{f.dateTime(activeCandidate.hiredAt)}</dd>
          </div>
        )}
        <div className="sm:col-span-2 lg:col-span-3">
          <dt className="text-xs text-muted-foreground">{t('fields.matchedSkills')}</dt>
          <dd>{activeCandidate.matchedSkills.length > 0 ? activeCandidate.matchedSkills.join(', ') : '-'}</dd>
        </div>
        {activeCandidate.notes && (
          <div className="sm:col-span-2 lg:col-span-3">
            <dt className="text-xs text-muted-foreground">{t('fields.notes')}</dt>
            <dd className="whitespace-pre-wrap text-muted-foreground">{activeCandidate.notes}</dd>
          </div>
        )}
      </dl>

      {showNotErased && <CandidateCvAndConsentSummary candidate={activeCandidate} isGlobalOrg={isGlobalOrg} />}
      {showNotErased && <ReturningApplicantHistoryPanel candidate={activeCandidate} />}

      {showNotErased && activeCandidate.stage !== 'hired' && (
        <section className="mt-4 border-t pt-4">
          <p className="mb-2 text-xs font-medium text-foreground">{t('pipeline.moveTo')}</p>
          <div className="flex flex-wrap gap-2">
            {HR_CANDIDATE_TRANSITION_STAGES.filter((s) => s !== transitionBaseStage).map((targetStage) => {
              const check = checkCandidateTransition({
                from: transitionBaseStage,
                to: targetStage,
                hasScheduledInterview: activeCandidate.interviewEventId !== null,
                agreedWage: activeCandidate.agreedWage,
                startDate: activeCandidate.plannedStartOn,
                allowReopen: transitionBaseStage === 'rejected',
              });
              return (
                <Button
                  key={targetStage}
                  size="sm"
                  variant={targetStage === 'rejected' ? 'outline' : 'secondary'}
                  className="max-md:min-w-11"
                  disabled={!check.allowed || move.isPending || erase.isPending}
                  loading={move.isPending && move.variables === targetStage}
                  onClick={() => move.mutate(targetStage)}
                  data-testid={`hr-stage-${targetStage}`}
                >
                  {t(`stages.${targetStage}`)}
                </Button>
              );
            })}
          </div>
          {move.error && <ErrorText>{errorMessage(move.error)}</ErrorText>}
        </section>
      )}

      {showNotErased && (
        <>
          <InterviewSchedulePanel
            key={`${activeCandidate.id}-${activeCandidate.interviewStartsAt ?? 'none'}-${activeCandidate.interviewerUserId ?? 'none'}`}
            candidate={activeCandidate}
          />
          <InterviewBookingLinksPanel
            candidate={activeCandidate}
            interviewers={interviewersQuery.data ?? []}
            onCreatedPath={(path) => setLatestBookingPath(path)}
          />
          <RecruitingBriefPanel
            candidateId={activeCandidate.id}
            candidateVersion={`${activeCandidate.updatedAt}:${activeCandidate.openingId ?? ''}:${activeCandidate.interviewEventId ?? ''}:${opening?.updatedAt ?? ''}:${activeCandidate.openingTitle ?? ''}:${activeCandidate.departmentName ?? ''}`}
          />
          <CandidateScreenPanel
            candidateId={activeCandidate.id}
            candidateVersion={`${activeCandidate.updatedAt}:${activeCandidate.openingId ?? ''}:${opening?.updatedAt ?? ''}:${activeCandidate.matchedSkills.join(',')}:${activeCandidate.yearsExperience ?? ''}:${activeCandidate.expectedWage ?? ''}`}
          />
          <InterviewScorecardsPanel candidate={activeCandidate} interviewers={interviewersQuery.data ?? []} />
          <JobOffersPanel candidate={activeCandidate} opening={opening} localToday={localToday} isGlobalOrg={isGlobalOrg} />
          <CandidateEmailPanel
            key={`email:${activeCandidate.id}`}
            candidate={activeCandidate}
            opening={opening}
            latestBookingPath={latestBookingPath}
          />
          {activeCandidate.stage !== 'hired' && activeCandidate.stage !== 'rejected' && (
            <EngageInvitePanel candidate={activeCandidate} isGlobalOrg={isGlobalOrg} />
          )}
          <HireCandidatePanel
            key={`hire:${activeCandidate.id}`}
            candidate={activeCandidate}
            opening={opening}
            departments={departments}
            isGlobalOrg={isGlobalOrg}
            localToday={localToday}
          />
        </>
      )}

      <HrRecordMinutesPanel candidateId={activeCandidate.id} />

      {showErasedBanner && activeCandidate.erasedAt !== null && (
        <Alert className="mt-4">{t('erase.done', { at: f.dateTime(activeCandidate.erasedAt) })}</Alert>
      )}

      {canErase && (
        <section className="mt-4 border-t pt-4" data-testid="hr-candidate-erase-panel">
          {!confirmErase ? (
            <Button size="sm" variant="destructive" aria-expanded={confirmErase} onClick={() => setConfirmErase(true)} data-testid="hr-candidate-erase-ask">
              {t('erase.action')}
            </Button>
          ) : (
            <div className="space-y-2 rounded-md bg-destructive/10 p-3">
              <p className="text-sm text-foreground">{t('erase.confirmText')}</p>
              <div className="flex gap-2">
                <Button size="sm" variant="destructive" loading={erase.isPending} disabled={erase.isPending || move.isPending} onClick={() => erase.mutate()} data-testid="hr-candidate-erase-confirm">
                  {t('erase.confirmButton')}
                </Button>
                <Button size="sm" variant="ghost" className="max-md:min-w-11" disabled={erase.isPending} onClick={() => setConfirmErase(false)}>
                  {t('cancel')}
                </Button>
              </div>
              {erase.error &&
                (isStepUpRequired(erase.error) ? (
                  <StepUpPrompt action={t('erase.confirmButton')} onVerified={() => erase.mutate()} onCancel={() => erase.reset()} />
                ) : (
                  <ErrorText>{errorMessage(erase.error)}</ErrorText>
                ))}
            </div>
          )}
        </section>
      )}
    </Card>
  );
}

function syncRecruitingUrlParams(patch: Partial<{
  view: RecruitingPipelineView;
  focus: RecruitingPipelineFocusMode;
  stage: HrCandidateStage | '';
  candidateId: string | null;
}>): string | null {
  if (typeof window === 'undefined' || !window.location || typeof window.history?.replaceState !== 'function') {
    return null;
  }
  const nextSearch = buildRecruitingPipelineSearchParams(window.location.search ?? '', patch);
  const pathname = window.location.pathname ?? '';
  const hash = window.location.hash ?? '';
  const nextUrl = `${pathname}${nextSearch}${hash}`;
  if (nextUrl !== `${pathname}${window.location.search ?? ''}${hash}`) {
    window.history.replaceState(window.history.state, '', nextUrl);
  }
  return nextSearch;
}

export interface HrRecruitingContentProps {
  urlSearch?: string | undefined;
  navKey?: string | undefined;
}

export function HrRecruitingContent({ urlSearch, navKey }: HrRecruitingContentProps = {}) {
  const t = useTranslations('hrRecruiting');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const mountedRef = useMountedRef();
  const org = useQuery(orpc.org.get.queryOptions());
  const owner = org.data?.role === 'owner';
  const isManager = org.data?.role === 'owner' || org.data?.role === 'admin';
  const canQueryHeadcountQuota = isManager || org.data?.role === 'member';
  const effectiveSearch =
    urlSearch !== undefined ? urlSearch : (typeof window === 'undefined' ? '' : (window.location?.search ?? ''));
  const initialUrlState = resolveRecruitingPipelineUrlState(effectiveSearch);
  const deepLinkedHeadcountSlots = (() => {
    const qs = new URLSearchParams(effectiveSearch);
    return qs.get('tab') === 'headcount_slots' || qs.get('section') === 'headcount_slots';
  })();

  const [boardOrgContext, setBoardOrgContext] = useState<HrRecruitingOrgContext | null>(null);
  const isGlobalOrg =
    boardOrgContext?.isGlobalPack ??
    (org.data?.localizationPack ? isGlobalPack(org.data.localizationPack) : false);
  const resolvedOrgTimezone =
    boardOrgContext?.orgTimezone ?? resolveOrgTimezone(org.data ?? {});
  const localToday =
    boardOrgContext?.localToday ?? localDateInTimeZone(new Date(), resolvedOrgTimezone);

  const [view, setView] = useState<RecruitingPipelineView>(initialUrlState.view);
  const [focus, setFocus] = useState<RecruitingPipelineFocusMode>(initialUrlState.focus);
  const [showClosed, setShowClosed] = useState(false);
  const [selectedOpeningId, setSelectedOpeningId] = useState('');
  const [selectedStage, setSelectedStage] = useState<HrCandidateStage | ''>(initialUrlState.stage);
  const [selectedSource, setSelectedSource] = useState<HrCandidateSource | ''>('');
  const [selectedSourceChannel, setSelectedSourceChannel] = useState<HrCandidateSourceChannel | ''>('');
  const [addingOpening, setAddingOpening] = useState(false);
  const [editingOpening, setEditingOpening] = useState<HrOpeningView | null>(null);
  const [uploadingCv, setUploadingCv] = useState(false);
  const [cvDraftProposal, setCvDraftProposal] = useState<HrCvExtractDraft | null>(null);
  const [cvDraftSeq, setCvDraftSeq] = useState(0);
  const [addingCandidate, setAddingCandidate] = useState(false);
  const [activeCandidateId, setActiveCandidateId] = useState<string | null>(initialUrlState.candidateId);
  const [boardCards, setBoardCards] = useState<readonly HrRecruitingPipelineCard[]>([]);
  const pipelineContainerRef = useRef<HTMLDivElement>(null);

  const handleOrgContext = useCallback((ctx: HrRecruitingOrgContext) => {
    setBoardOrgContext((prev) =>
      prev &&
      prev.isGlobalPack === ctx.isGlobalPack &&
      prev.orgTimezone === ctx.orgTimezone &&
      prev.localToday === ctx.localToday
        ? prev
        : ctx,
    );
  }, []);

  const entitiesQuery = useQuery({ ...orpc.legalEntities.list.queryOptions(), ...ONCE });
  const deptQuery = useQuery({ ...orpc.hr.departments.list.queryOptions({ input: { includeArchived: false } }), ...ONCE });
  const openingsListOptions = orpc.hr.recruiting.openings.list.queryOptions({
    input: { status: 'all', limit: 200 },
  });
  const openingsQuery = useQuery({
    ...openingsListOptions,
    ...ONCE,
  });
  const openings = openingsQuery.data ?? [];
  const selectedOpening = selectedOpeningId ? openings.find((o) => o.id === selectedOpeningId) ?? null : null;
  const knownTotalCandidates = selectedOpening && !selectedStage && !selectedSource && !selectedSourceChannel ? selectedOpening.candidateCount : undefined;
  const candidatesQuery = useInfiniteQuery({
    ...orpc.hr.recruiting.candidates.list.infiniteOptions({
      input: (cursor: string | undefined) => ({
        ...(selectedOpeningId ? { openingId: selectedOpeningId } : {}),
        ...(selectedStage ? { stage: selectedStage } : {}),
        ...(selectedSource ? { source: selectedSource } : {}),
        ...(selectedSourceChannel ? { sourceChannel: selectedSourceChannel } : {}),
        ...(cursor ? { cursor } : {}),
        limit: CANDIDATE_PAGE_SIZE,
      }),
      initialPageParam: undefined as string | undefined,
      // Determine pagination continuation strictly from the candidate page itself, never from cached opening counts (`staleTime: Infinity`).
      getNextPageParam: (lastPage: HrCandidateView[]) => nextCandidateCursor(lastPage, CANDIDATE_PAGE_SIZE),
    }),
    ...ONCE,
  });

  const toggleOpening = useMutation({
    mutationFn: (o: HrOpeningView) =>
      client.hr.recruiting.openings.close({ openingId: o.id, reopen: o.status === 'closed' }),
    onMutate: (o) =>
      prepareOptimisticQueueMutation<HrOpeningView>({
        itemId: o.id,
        cancelPrefixKey: orpc.hr.recruiting.openings.list.key(),
        queryKey: openingsListOptions.queryKey,
        statusFilter: '',
        nextStatus: o.status === 'closed' ? 'open' : 'closed',
        previousNote: undefined,
        updateRow: (row) => ({
          ...row,
          status: o.status === 'closed' ? 'open' : 'closed',
          closedAt: o.status === 'closed' ? null : new Date().toISOString(),
        }),
      }),
    onError: (err, _o, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        formatRollbackToast: (message) => t('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, o, context) => {
      if (!isSameOrgContext(context)) return;
      toast(
        o.status === 'closed' ? t('toast.openingReopened') : t('toast.openingClosed'),
        'success',
      );
    },
    onSettled: async (_res, _err, _o, context) => {
      if (!isSameOrgContext(context)) return;
      await refresh();
    },
  });

  const entities = entitiesQuery.data ?? [];
  const departments = deptQuery.data ?? [];
  const visibleOpenings = showClosed ? openings : openings.filter((o) => o.status === 'open');
  const candidates = flattenCandidatePages(candidatesQuery.data?.pages);

  const peekItems = view === 'board' && isManager
    ? boardCards.map((card) => ({ id: card.candidateId }))
    : candidates.map((c) => ({ id: c.id }));

  const peekInList = activeCandidateId !== null && peekItems.some((item) => item.id === activeCandidateId);
  const peekResetKey = `${view}:${selectedOpeningId}:${selectedStage}:${focus}`;

  const peek = useListPeekNav({
    items: peekItems,
    getId: (item) => item.id,
    containerRef: pipelineContainerRef,
    enabled: peekItems.length > 0 && (activeCandidateId === null || peekInList),
    resetKey: peekResetKey,
  });

  const prevPeekRef = useRef<{ open: boolean; selectedId: string | null }>({
    open: peek.open,
    selectedId: peek.selectedId,
  });
  useEffect(() => {
    const prev = prevPeekRef.current;
    prevPeekRef.current = { open: peek.open, selectedId: peek.selectedId };
    if (peek.open && peek.selectedId && (!prev.open || peek.selectedId !== prev.selectedId)) {
      setActiveCandidateId(peek.selectedId);
    }
  }, [peek.open, peek.selectedId]);

  const prevPeekResetKeyRef = useRef(peekResetKey);
  useEffect(() => {
    if (prevPeekResetKeyRef.current === peekResetKey) return;
    prevPeekResetKeyRef.current = peekResetKey;
    setActiveCandidateId(null);
  }, [peekResetKey]);

  const lastWrittenSearchRef = useRef<string>(effectiveSearch);
  const writeRecruitingUrlParams = useCallback(
    (
      patch: Partial<{
        view: RecruitingPipelineView;
        focus: RecruitingPipelineFocusMode;
        stage: HrCandidateStage | '';
        candidateId: string | null;
      }>,
    ) => {
      const nextSearch = syncRecruitingUrlParams(patch);
      if (nextSearch !== null) {
        lastWrittenSearchRef.current = nextSearch;
      }
    },
    [],
  );

  const lastSyncedCandidateRef = useRef<string | null>(initialUrlState.candidateId);
  useEffect(() => {
    if (lastSyncedCandidateRef.current === activeCandidateId) return;
    lastSyncedCandidateRef.current = activeCandidateId;
    writeRecruitingUrlParams({ candidateId: activeCandidateId });
  }, [activeCandidateId, writeRecruitingUrlParams]);

  const peekCloseRef = useRef<() => void>(() => undefined);
  peekCloseRef.current = () => {
    if (peek.open || peek.selectedId !== null) {
      peek.closePeek();
    }
  };
  const selectedOpeningIdRef = useRef<string>(selectedOpeningId);
  selectedOpeningIdRef.current = selectedOpeningId;

  const applyExternalUrlSearch = useCallback((rawSearch: string) => {
    const nextUrlState = resolveRecruitingPipelineUrlState(rawSearch);
    const shouldClearOpening =
      nextUrlState.focus !== 'all' || nextUrlState.stage !== '' || nextUrlState.candidateId !== null;
    const nextOpeningId = shouldClearOpening ? '' : selectedOpeningIdRef.current;
    prevPeekResetKeyRef.current = `${nextUrlState.view}:${nextOpeningId}:${nextUrlState.stage}:${nextUrlState.focus}`;
    lastSyncedCandidateRef.current = nextUrlState.candidateId;
    lastWrittenSearchRef.current = rawSearch;
    startTransition(() => {
      setView(nextUrlState.view);
      setFocus(nextUrlState.focus);
      setSelectedStage(nextUrlState.stage);
      setActiveCandidateId(nextUrlState.candidateId);
      if (shouldClearOpening) {
        setSelectedOpeningId('');
        setSelectedSource('');
        setSelectedSourceChannel('');
      }
    });
    if (nextUrlState.candidateId === null) {
      peekCloseRef.current();
    }
  }, []);

  const lastExternalNavRef = useRef<{ search: string | undefined; navKey: string | undefined }>({
    search: urlSearch,
    navKey,
  });
  useEffect(() => {
    if (urlSearch === undefined) return;
    const prev = lastExternalNavRef.current;
    if (prev.search === urlSearch && prev.navKey === navKey) return;
    const navKeyChanged = navKey !== undefined && navKey !== prev.navKey;
    lastExternalNavRef.current = { search: urlSearch, navKey };
    if (!navKeyChanged && urlSearch === lastWrittenSearchRef.current) return;
    applyExternalUrlSearch(urlSearch);
  }, [urlSearch, navKey, applyExternalUrlSearch]);

  useEffect(() => {
    if (urlSearch !== undefined) return;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onPopState = () => {
      const nextSearch = window.location?.search ?? '';
      if (nextSearch === lastWrittenSearchRef.current) return;
      applyExternalUrlSearch(nextSearch);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [urlSearch, applyExternalUrlSearch]);

  const openCandidateId = activeCandidateId;
  const peekOpen = activeCandidateId !== null;
  const activePeek = peek.open && peek.selectedId === activeCandidateId ? peek : undefined;

  const openCandidateSheet = (candidateId: string, trigger?: HTMLElement | null) => {
    setActiveCandidateId(candidateId);
    const inPeekList = peekItems.some((item) => item.id === candidateId);
    if (inPeekList) {
      peek.openPeek(candidateId, trigger);
    } else if (peek.open) {
      peek.closePeek();
    }
  };

  const closeCandidateSheet = () => {
    setActiveCandidateId(null);
    if (peek.open || peek.selectedId !== null) {
      peek.closePeek();
    }
  };

  const handleViewChange = (nextView: RecruitingPipelineView) => {
    startTransition(() => {
      setView(nextView);
      if (nextView === 'board') {
        setSelectedSource('');
        setSelectedSourceChannel('');
      }
    });
    writeRecruitingUrlParams({ view: nextView });
  };

  const handleFocusChange = (nextFocus: RecruitingPipelineFocusMode) => {
    startTransition(() => {
      setFocus(nextFocus);
      if (nextFocus !== 'all') {
        if (view !== 'board') setView('board');
        if (selectedStage !== '') setSelectedStage('');
        setSelectedSource('');
        setSelectedSourceChannel('');
      }
    });
    writeRecruitingUrlParams({
      ...(nextFocus !== 'all' ? { view: 'board', stage: '' } : {}),
      focus: nextFocus,
    });
  };

  const handleStageChange = (nextStage: HrCandidateStage | '') => {
    startTransition(() => setSelectedStage(nextStage));
    writeRecruitingUrlParams({ stage: nextStage });
  };

  const candidateFromList = openCandidateId ? candidates.find((c) => c.id === openCandidateId) ?? null : null;
  const deepLinkCandidateQuery = useQuery({
    ...orpc.hr.recruiting.candidates.get.queryOptions({ input: { candidateId: openCandidateId ?? '' } }),
    enabled: Boolean(openCandidateId) && candidateFromList === null,
    ...ONCE,
    gcTime: 0,
  });
  const selectedCandidate = candidateFromList ?? deepLinkCandidateQuery.data ?? null;
  const trustworthyTotal =
    knownTotalCandidates !== undefined &&
    knownTotalCandidates >= candidates.length &&
    (!candidatesQuery.hasNextPage || knownTotalCandidates > candidates.length)
      ? knownTotalCandidates
      : undefined;
  const showPaginationStatus =
    candidatesQuery.hasNextPage ||
    (trustworthyTotal !== undefined && trustworthyTotal > CANDIDATE_PAGE_SIZE) ||
    (candidatesQuery.data?.pages.length ?? 0) > 1;

  const openPositionsCount = openings.filter((o) => o.status === 'open').length;
  const interviewCount = candidates.filter((c) => c.stage === 'interview').length;
  const offerCount = candidates.filter((c) => c.stage === 'offer').length;

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <>
            <Button variant="outline" className="max-md:min-h-11" aria-expanded={addingOpening} disabled={addingOpening} onClick={() => setAddingOpening(true)} data-testid="hr-opening-new">
              {t('newOpening')}
            </Button>
            <Button
              variant="outline"
              className="max-md:min-h-11"
              aria-expanded={uploadingCv}
              disabled={uploadingCv}
              onClick={() => {
                setUploadingCv(true);
                setAddingCandidate(false);
                setCvDraftProposal(null);
              }}
              data-testid="hr-cv-upload-open"
            >
              {t('newCvUpload')}
            </Button>
            <Button
              className="max-md:min-h-11"
              aria-expanded={addingCandidate}
              disabled={addingCandidate}
              onClick={() => {
                setCvDraftProposal(null);
                setUploadingCv(false);
                setAddingCandidate(true);
              }}
              data-testid="hr-candidate-new"
            >
              {t('newCandidate')}
            </Button>
          </>
        }
      />

      {addingOpening && (
        <OpeningForm
          departments={departments}
          entities={entities}
          isOwnerOrAdmin={isManager}
          isGlobalOrg={isGlobalOrg}
          {...(org.data?.slug ? { orgSlug: org.data.slug } : {})}
          onClose={() => setAddingOpening(false)}
        />
      )}
      {editingOpening && (
        <OpeningForm
          key={editingOpening.id}
          opening={editingOpening}
          departments={departments}
          entities={entities}
          isOwnerOrAdmin={isManager}
          isGlobalOrg={isGlobalOrg}
          {...(org.data?.slug ? { orgSlug: org.data.slug } : {})}
          onClose={() => setEditingOpening(null)}
        />
      )}
      {uploadingCv && (
        <CvIntakePanel
          openings={openings}
          {...(selectedOpeningId ? { defaultOpeningId: selectedOpeningId } : {})}
          onDraftReady={(draft) => {
            setUploadingCv(false);
            setCvDraftProposal(draft);
            setCvDraftSeq((n) => n + 1);
            setAddingCandidate(true);
          }}
          onClose={() => setUploadingCv(false)}
        />
      )}
      {addingCandidate && (
        <CandidateForm
          key={cvDraftProposal ? `cv:${cvDraftSeq}` : 'blank'}
          openings={openings}
          {...(cvDraftProposal ? { cvDraft: cvDraftProposal } : {})}
          {...(selectedOpeningId ? { defaultOpeningId: selectedOpeningId } : {})}
          onClose={() => {
            setAddingCandidate(false);
            setCvDraftProposal(null);
          }}
        />
      )}

      <StatStrip columns={4} data-testid="hr-recruiting-stat-strip">
        <StatCard density="compact" label={t('openingsTitle')} value={f.number(openPositionsCount)} />
        <StatCard
          density="compact"
          label={t('candidatesTitle')}
          value={f.number(trustworthyTotal ?? candidates.length)}
          active={selectedStage === ''}
          onClick={() => handleStageChange('')}
        />
        <StatCard
          density="compact"
          label={t('stages.interview')}
          value={f.number(interviewCount)}
          active={selectedStage === 'interview'}
          onClick={() => handleStageChange(selectedStage === 'interview' ? '' : 'interview')}
        />
        <StatCard
          density="compact"
          label={t('stages.offer')}
          value={f.number(offerCount)}
          active={selectedStage === 'offer'}
          onClick={() => handleStageChange(selectedStage === 'offer' ? '' : 'offer')}
        />
      </StatStrip>

      <HrHeadcountQuotaStrip
        id="hr-recruiting-headcount-quota"
        enabled={canQueryHeadcountQuota}
        isOwnerOrAdmin={isManager}
        scrollOnReady={deepLinkedHeadcountSlots}
      />

      {isManager && (
        <HrRecruitingLyStrip
          isManager={isManager}
          openingId={selectedOpeningId || undefined}
          onFocusSelect={(nextFocus) => handleFocusChange(nextFocus)}
          onOrgContext={handleOrgContext}
        />
      )}

      <div ref={pipelineContainerRef} className="min-w-0 [contain:layout_style_paint] print:[contain:none]">
      <section className="min-w-0">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-medium text-foreground">{t('candidatesTitle')}</h2>
          {isManager && (
            <SegmentedControl
              value={view}
              onValueChange={(next) => handleViewChange(next as RecruitingPipelineView)}
              aria-label={t('pipelineBoard.viewSwitcherAria')}
              data-testid="hr-pipeline-view-switcher"
            >
              <SegmentedControlItem
                value="board"
                className="min-h-11"
                data-testid="hr-pipeline-view-board"
              >
                {t('pipelineBoard.viewBoard')}
              </SegmentedControlItem>
              <SegmentedControlItem
                value="table"
                className="min-h-11"
                data-testid="hr-pipeline-view-table"
              >
                {t('pipelineBoard.viewTable')}
              </SegmentedControlItem>
            </SegmentedControl>
          )}
        </div>

        {view === 'board' && isManager ? (
          <HrRecruitingPipelineBoard
            isManager={isManager}
            openings={openings}
            openingId={selectedOpeningId || undefined}
            onSelectOpeningId={(id) => startTransition(() => setSelectedOpeningId(id))}
            hasActiveTableFilters={selectedSource !== '' || selectedSourceChannel !== ''}
            onClearFilters={() => {
              startTransition(() => {
                setSelectedOpeningId('');
                setFocus('all');
                setSelectedStage('');
                setSelectedSource('');
                setSelectedSourceChannel('');
              });
              writeRecruitingUrlParams({ focus: 'all', stage: '' });
            }}
            source={selectedSource || undefined}
            focus={focus}
            stageHighlight={selectedStage}
            selectedCandidateId={openCandidateId}
            onFocusChange={handleFocusChange}
            onClearStageHighlight={() => handleStageChange('')}
            onSelectCandidate={(id, trigger) => openCandidateSheet(id, trigger)}
            onBoardCardsChange={setBoardCards}
            onOrgContext={handleOrgContext}
          />
        ) : (
          <>
            <Card className="block gap-0 py-0 [&>div:last-child]:rounded-none [&>div:last-child]:border-0" data-testid="hr-recruiting-candidates-card">
              <FilterBar
                variant="embedded"
                data-testid="hr-recruiting-candidates-filter"
                filters={
                  <>
                    <NativeSelect className="min-w-0 max-w-full" value={selectedOpeningId} onChange={(e) => { const v = e.target.value; startTransition(() => setSelectedOpeningId(v)); }} aria-label={t('fields.opening')}>
                      <NativeSelectOption value="">{t('allOpenings')}</NativeSelectOption>
                      {openings.map((o) => (
                        <NativeSelectOption key={o.id} value={o.id}>
                          {o.title}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    <NativeSelect className="min-w-0 max-w-full" value={selectedStage} onChange={(e) => handleStageChange(e.target.value as HrCandidateStage | '')} aria-label={t('fields.stage')}>
                      <NativeSelectOption value="">{t('allStages')}</NativeSelectOption>
                      {HR_CANDIDATE_STAGES.map((st) => (
                        <NativeSelectOption key={st} value={st}>
                          {t(`stages.${st}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    <NativeSelect
                      className="min-w-0 max-w-full max-md:[&_select]:min-h-11"
                      value={selectedSource}
                      onChange={(e) => { const v = e.target.value as HrCandidateSource | ''; startTransition(() => setSelectedSource(v)); }}
                      aria-label={t('sourceLabel')}
                      data-testid="hr-filter-source"
                    >
                      <NativeSelectOption value="">{t('allSources')}</NativeSelectOption>
                      {HR_CANDIDATE_SOURCES.map((src) => (
                        <NativeSelectOption key={src} value={src}>
                          {t(`sources.${src}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    <NativeSelect
                      className="min-w-0 max-w-full max-md:[&_select]:min-h-11"
                      value={selectedSourceChannel}
                      onChange={(e) => { const v = e.target.value as HrCandidateSourceChannel | ''; startTransition(() => setSelectedSourceChannel(v)); }}
                      aria-label={t('channelLabel')}
                      data-testid="hr-filter-source-channel"
                    >
                      <NativeSelectOption value="">{t('allChannels')}</NativeSelectOption>
                      {HR_CANDIDATE_SOURCE_CHANNELS.map((ch) => (
                        <NativeSelectOption key={ch} value={ch}>
                          {t(`channels.${ch}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </>
                }
                hasActiveFilters={selectedOpeningId !== '' || selectedStage !== '' || selectedSource !== '' || selectedSourceChannel !== ''}
                onClearAll={() => {
                  startTransition(() => {
                    setSelectedOpeningId('');
                    setSelectedStage('');
                    setSelectedSource('');
                    setSelectedSourceChannel('');
                  });
                  writeRecruitingUrlParams({ stage: '' });
                }}
                clearLabel={t('clearFilters')}
              />
              {candidatesQuery.isPending ? (
                <div className="p-4">
                  <HrDataTableSkeleton columns={7} rows={4} testId="hr-candidates-skeleton" />
                </div>
              ) : candidatesQuery.error && candidates.length === 0 ? (
                <div className="p-4">
                  <ErrorText>{errorMessage(candidatesQuery.error)}</ErrorText>
                </div>
              ) : candidates.length === 0 ? (
                <div className="p-4">
                  <Empty title={t('emptyCandidates')} hint={t('emptyCandidatesHint')} compact />
                </div>
              ) : (
                <DataTable stacked head={[t('fields.candidateName'), t('fields.opening'), t('sourceLabel'), t('fields.stage'), t('fields.expectedWage', { currency: orgCurrency }), t('fields.interview'), '']} numeric={[4]}>
                  {candidates.map((c) => (
                    <TableRow key={c.id} data-testid="hr-candidate-row" data-peek-row={c.id}>
                      <TableCell data-label={t('fields.candidateName')} className="font-medium">
                        <span>{c.displayName}</span>
                        {c.erasedAt === null && <ReturningApplicantBadge count={c.returningCount} />}
                      </TableCell>
                      <TableCell data-label={t('fields.opening')}>{c.openingTitle ?? '-'}</TableCell>
                      <TableCell data-label={t('sourceLabel')}>
                        <Badge variant="outline">
                          {c.sourceChannel ? t(`channels.${c.sourceChannel}`) : t(`sources.${c.source}`)}
                        </Badge>
                      </TableCell>
                      <TableCell data-label={t('fields.stage')}>
                        <Badge variant="outline">{t(`stages.${c.stage}`)}</Badge>
                      </TableCell>
                      <TableCell data-label={t('fields.expectedWage', { currency: orgCurrency })} className={NUM}>
                        {c.agreedWage ? (
                          <MoneyText>{f.money(c.agreedWage)}</MoneyText>
                        ) : c.expectedWage ? (
                          <MoneyText>{f.money(c.expectedWage)}</MoneyText>
                        ) : (
                          '-'
                        )}
                      </TableCell>
                      <TableCell data-label={t('fields.interview')}>
                        {c.interviewStartsAt ? (
                          <div>
                            <span>{f.dateTime(c.interviewStartsAt)}</span>
                            {c.interviewerName && <p className="text-xs text-muted-foreground">{c.interviewerName}</p>}
                          </div>
                        ) : (
                          '-'
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="max-md:min-w-11"
                          data-peek-trigger={c.id}
                          onClick={(e) => openCandidateSheet(c.id, e.currentTarget)}
                          data-testid="hr-candidate-open"
                        >
                          {t('open')}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </DataTable>
              )}
            </Card>
            {candidatesQuery.error && candidates.length > 0 && (
              <div className="mt-3">
                <ErrorText>{errorMessage(candidatesQuery.error)}</ErrorText>
              </div>
            )}
            {showPaginationStatus && candidates.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3" data-testid="hr-candidate-pagination">
                <p className="text-xs text-muted-foreground" data-testid="hr-candidate-loaded-count">
                  {trustworthyTotal !== undefined
                    ? t('pagination.loadedOfTotal', { loaded: String(candidates.length), total: String(trustworthyTotal) })
                    : candidatesQuery.hasNextPage
                      ? t('pagination.loadedMoreAvailable', { loaded: String(candidates.length) })
                      : t('pagination.loadedAll', { loaded: String(candidates.length) })}
                </p>
                {candidatesQuery.hasNextPage && (
                  <Button
                    variant="outline"
                    size="sm"
                    loading={candidatesQuery.isFetchingNextPage}
                    onClick={() => void candidatesQuery.fetchNextPage()}
                    data-testid="hr-candidate-load-more"
                  >
                    {t('pagination.loadMore')}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </section>
      </div>

      {openings.some((o) => o.status === 'open' && o.publicEnabled) && (
        <PublicCareersLinkBar orgSlug={org.data?.slug} />
      )}

      <div className="min-w-0 [contain:layout_style_paint] print:[contain:none]">
      <section className="min-w-0">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-medium text-foreground">{t('openingsTitle')}</h2>
          <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <Checkbox checked={showClosed} onCheckedChange={(checked) => startTransition(() => setShowClosed(Boolean(checked)))} />
            {t('showClosedOpenings')}
          </label>
        </div>
        {toggleOpening.error && <ErrorText>{errorMessage(toggleOpening.error)}</ErrorText>}
        {openingsQuery.isPending ? (
          <HrDataTableSkeleton columns={5} rows={3} testId="hr-openings-skeleton" />
        ) : openingsQuery.error ? (
          <ErrorText>{errorMessage(openingsQuery.error)}</ErrorText>
        ) : visibleOpenings.length === 0 ? (
          <Empty title={t('emptyOpenings')} hint={t('emptyOpeningsHint')} />
        ) : (
          <DataTable stacked head={[t('fields.openingTitle'), t('fields.departmentName'), t('fields.budgetBand'), t('fields.candidateCount'), '']} numeric={[2, 3]}>
            {visibleOpenings.map((o) => {
              const band =
                o.budgetMinWage && o.budgetMaxWage
                  ? `${f.money(o.budgetMinWage)} - ${f.money(o.budgetMaxWage)}`
                  : o.budgetMinWage
                    ? `>= ${f.money(o.budgetMinWage)}`
                    : o.budgetMaxWage
                      ? `<= ${f.money(o.budgetMaxWage)}`
                      : '-';
              return (
                <TableRow key={o.id} data-testid="hr-opening-row">
                  <TableCell data-label={t('fields.openingTitle')} className="font-medium">
                    <button
                      type="button"
                      aria-pressed={selectedOpeningId === o.id}
                      className="inline-flex items-center text-left hover:underline max-md:min-h-11"
                      onClick={() => startTransition(() => setSelectedOpeningId((cur) => (cur === o.id ? '' : o.id)))}
                    >
                      {o.title}
                    </button>
                    {o.status === 'open' && o.publicEnabled && (
                      <Badge className="ml-2" variant="outline">
                        {t('stage7f.publicEnabledBadge')}
                      </Badge>
                    )}
                    {o.status === 'closed' && (
                      <Badge className="ml-2" variant="secondary">
                        {t('openingStatus.closed')}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell data-label={t('fields.departmentName')}>{o.departmentName ?? '-'}</TableCell>
                  <TableCell data-label={t('fields.budgetBand')} className={NUM}>{band === '-' ? '-' : <MoneyText>{band}</MoneyText>}</TableCell>
                  <TableCell data-label={t('fields.candidateCount')} className={NUM}>{o.candidateCount}</TableCell>
                  <TableCell className="space-x-1 text-right">
                    {(() => {
                      const orgSlug = getCurrentOrg();
                      return orgSlug ? (
                        <Link
                          to={messengerObjectThreadPath(orgSlug, 'hr_opening', o.id) as never}
                          className={buttonVariants({ variant: 'ghost', size: 'sm', className: PHONE_TARGET })}
                          data-testid="hr-opening-messenger-link"
                        >
                          {t('discussInMessenger')}
                        </Link>
                      ) : null;
                    })()}
                    <Button variant="ghost" size="sm" className="max-md:min-w-11" onClick={() => setEditingOpening(o)}>
                      {t('edit')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="max-md:min-w-11"
                      loading={toggleOpening.isPending && toggleOpening.variables?.id === o.id}
                      disabled={toggleOpening.isPending}
                      onClick={() => toggleOpening.mutate(o)}
                    >
                      {o.status === 'open' ? t('closeOpening') : t('reopenOpening')}
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </DataTable>
        )}
      </section>
      </div>

      {isManager && (
        <div className="min-w-0 [contain:layout_style_paint] print:[contain:none]">
          <FunnelAnalyticsSection {...(selectedOpeningId ? { selectedOpeningId } : {})} isGlobalOrg={isGlobalOrg} />
        </div>
      )}
      {isManager && (
        <div className="min-w-0 [contain:layout_style_paint] print:[contain:none]">
          <HrPreboardingPanel candidates={candidates} />
        </div>
      )}
      {isManager && (
        <div className="min-w-0 [contain:layout_style_paint] print:[contain:none]">
          <HrRecruitingFollowUpPanel
            entities={entities}
            onReviewCandidate={(candidateId) => openCandidateSheet(candidateId)}
          />
        </div>
      )}

      <HrCandidatePeekSheet
        open={peekOpen}
        candidateId={openCandidateId}
        candidate={selectedCandidate}
        isLoadingCandidate={Boolean(openCandidateId) && !selectedCandidate && deepLinkCandidateQuery.isPending}
        candidateError={openCandidateId && !selectedCandidate ? deepLinkCandidateQuery.error : undefined}
        openings={openings}
        departments={departments}
        owner={owner}
        isGlobalOrg={isGlobalOrg}
        localToday={localToday}
        peek={activePeek}
        onClose={closeCandidateSheet}
        renderEditForm={({ candidate, onClose }) => (
          <CandidateForm candidate={candidate} openings={openings} embedded onClose={onClose} />
        )}
        renderInterviewSchedule={({ candidate }) => (
          <InterviewSchedulePanel
            key={`${candidate.id}-${candidate.interviewStartsAt ?? 'none'}-${candidate.interviewerUserId ?? 'none'}`}
            candidate={candidate}
          />
        )}
        renderRecruitingBrief={({ candidateId, candidateVersion }) => (
          <RecruitingBriefPanel candidateId={candidateId} candidateVersion={candidateVersion} />
        )}
        renderCandidateScreen={({ candidateId, candidateVersion }) => (
          <CandidateScreenPanel candidateId={candidateId} candidateVersion={candidateVersion} />
        )}
        renderHirePanel={({ candidate, opening, departments: deptList, isGlobalOrg: globalFlag, localToday: todayStr, onHired }) => (
          <HireCandidatePanel
            key={`hire:${candidate.id}`}
            candidate={candidate}
            opening={opening}
            departments={deptList}
            isGlobalOrg={globalFlag}
            localToday={todayStr}
            onHired={onHired}
          />
        )}
      />
    </PageCanvas>
  );
}

export function HrRecruitingPage() {
  const { slug = '' } = (useParams({ strict: false }) as { slug?: string } | undefined) ?? {};
  const location = useLocation() as
    | { searchStr?: string; href?: string; state?: { __TSR_key?: string } }
    | undefined;
  const urlSearch = typeof location?.searchStr === 'string' ? location.searchStr : undefined;
  const navKey = location?.state?.__TSR_key ?? location?.href;
  return <HrRecruitingContent key={slug} urlSearch={urlSearch} navKey={navKey} />;
}
