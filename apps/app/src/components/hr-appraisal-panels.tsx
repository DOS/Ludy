// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13A (S13-1, #6740): Lightweight 3-step SME performance appraisal UI
// (HrAppraisalCyclesPanel, HrEmployeeAppraisalPanel, HrSelfAppraisalCard)
// with grounded OKR/recognition/Projects evidence and optional Ly qualitative draft.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_REVIEW_FINAL_OUTCOMES,
  HR_REVIEW_RATING_BANDS,
  vietnamToday,
  type HrAppraisalCycleView,
  type HrAppraisalParticipantView,
  type HrReviewCycleStatus,
  type HrReviewDraftAiState,
  type HrReviewFinalOutcome,
  type HrReviewRatingBand,
  type HrReviewStepStatus,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from './ai-action-button.tsx';
import { HrPerformanceCompWorkbench } from './hr/hr-performance-comp-workbench.tsx';
import { currentDefaultQuarter } from './hr-okr-panel.tsx';
import { Empty, ErrorText, LoadError, TableSkeleton } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

const CYCLE_BADGE: Record<HrReviewCycleStatus, 'warning' | 'default' | 'secondary'> = {
  draft: 'warning',
  open: 'default',
  closed: 'secondary',
};

const STEP_BADGE: Record<HrReviewStepStatus, 'warning' | 'default' | 'proposal' | 'success'> = {
  pending_self: 'warning',
  pending_manager: 'default',
  pending_final: 'proposal',
  finalized: 'success',
};

const BAND_BADGE: Record<HrReviewRatingBand, 'success' | 'default' | 'warning' | 'destructive'> = {
  exceeds: 'success',
  meets: 'default',
  developing: 'warning',
  needs_attention: 'destructive',
};

function EvidenceSummaryBox({ p }: { p: HrAppraisalParticipantView }) {
  const t = useTranslations('hrEmployees.appraisal');
  const f = useFormat();
  return (
    <div className="space-y-2 rounded-lg border bg-muted/30 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2 font-medium text-foreground">
        <span>{t('evidenceTitle')}</span>
        <Badge variant="outline">
          {t('evidenceOkrsCount', { count: f.number(p.evidence.okrs.length) })}
        </Badge>
        <Badge variant="outline">
          {t('evidenceTasksCount', { count: f.number(p.evidence.completedTasksCount) })}
        </Badge>
        <Badge variant="outline">
          {t('evidenceRecognitionCount', {
            count: f.number(p.evidence.recognitionCount + p.evidence.kudosCount),
          })}
        </Badge>
        {p.evidence.activeDisciplineCount > 0 && (
          <Badge variant="destructive">
            {t('evidenceDisciplineCount', { count: f.number(p.evidence.activeDisciplineCount) })}
          </Badge>
        )}
      </div>
      {p.evidence.okrs.length > 0 && (
        <ul className="space-y-1 text-muted-foreground">
          {p.evidence.okrs.map((o) => (
            <li key={o.objectiveId}>
              {o.quarter} - {o.title} ({o.progressPct}%)
            </li>
          ))}
        </ul>
      )}
      {p.evidence.recognitions.length > 0 && (
        <ul className="space-y-1 text-muted-foreground">
          {p.evidence.recognitions.slice(0, 5).map((r) => (
            <li key={r.id}>
              [{r.entryKind}] {r.title} ({r.issuedOn})
            </li>
          ))}
        </ul>
      )}
      {p.evidence.completedTasks.length > 0 && (
        <ul className="space-y-1 text-muted-foreground">
          {p.evidence.completedTasks.slice(0, 6).map((task) => (
            <li key={task.taskId}>
              {task.projectName ? `[${task.projectName}] ` : ''}
              {task.title}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ManagerAndFinalizeForms({
  p,
  allowFinalize,
  onDone,
}: {
  p: HrAppraisalParticipantView;
  allowFinalize: boolean;
  onDone: () => void;
}) {
  const t = useTranslations('hrEmployees.appraisal');
  const { locale } = useLocaleSetting();

  const [mgrOpen, setMgrOpen] = useState(false);
  const [finOpen, setFinOpen] = useState(false);

  const [managerSummary, setManagerSummary] = useState(p.managerSummary ?? '');
  const [managerStrengths, setManagerStrengths] = useState(p.managerStrengths ?? '');
  const [managerGrowth, setManagerGrowth] = useState(p.managerGrowth ?? '');
  const [managerRatingBand, setManagerRatingBand] = useState<HrReviewRatingBand>(
    p.managerRatingBand ?? 'meets',
  );
  const [linkedOkrs, setLinkedOkrs] = useState<string[]>(p.linkedOkrObjectiveIds);
  const [linkedRecogs, setLinkedRecogs] = useState<string[]>(p.linkedRecognitionIds);
  const [aiStatus, setAiStatus] = useState<HrReviewDraftAiState | null>(null);

  const [finalRatingBand, setFinalRatingBand] = useState<HrReviewRatingBand>(
    p.finalRatingBand ?? p.managerRatingBand ?? 'meets',
  );
  const [finalOutcome, setFinalOutcome] = useState<HrReviewFinalOutcome>(
    p.finalOutcome ?? 'keep',
  );
  const [finalNote, setFinalNote] = useState(p.finalNote ?? '');

  const draftAi = useMutation({
    mutationFn: () =>
      client.hr.appraisal.reviewDraft({
        participantId: p.id,
        language: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (res) => {
      setAiStatus(res.status);
      setManagerSummary(res.managerSummary);
      setManagerStrengths(res.managerStrengths);
      setManagerGrowth(res.managerGrowth);
    },
  });

  const managerSubmit = useMutation({
    mutationFn: () =>
      client.hr.appraisal.managerSubmit({
        participantId: p.id,
        managerSummary: managerSummary.trim(),
        ...(managerStrengths.trim() ? { managerStrengths: managerStrengths.trim() } : {}),
        ...(managerGrowth.trim() ? { managerGrowth: managerGrowth.trim() } : {}),
        managerRatingBand,
        linkedOkrObjectiveIds: linkedOkrs,
        linkedRecognitionIds: linkedRecogs,
      }),
    onSuccess: () => {
      setFinalRatingBand(managerRatingBand);
      setMgrOpen(false);
      onDone();
    },
  });

  const finalize = useMutation({
    mutationFn: () =>
      client.hr.appraisal.finalize({
        participantId: p.id,
        finalRatingBand,
        finalOutcome,
        ...(finalNote.trim() ? { finalNote: finalNote.trim() } : {}),
      }),
    onSuccess: () => {
      setFinOpen(false);
      onDone();
    },
  });

  const toggleId = (list: string[], id: string, setList: (next: string[]) => void) => {
    setList(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {p.canManagerSubmit && (
          <Button
            type="button"
            size="sm"
            variant={mgrOpen ? 'outline' : 'default'}
            className={PHONE_TARGET}
            onClick={() => setMgrOpen((v) => !v)}
            data-testid={`hr-appraisal-manager-open-${p.id}`}
          >
            {mgrOpen ? t('closeForm') : t('managerReviewBtn')}
          </Button>
        )}
        {allowFinalize && p.canFinalize && (
          <Button
            type="button"
            size="sm"
            variant={finOpen ? 'outline' : 'secondary'}
            className={PHONE_TARGET}
            onClick={() => setFinOpen((v) => !v)}
            data-testid={`hr-appraisal-finalize-open-${p.id}`}
          >
            {finOpen ? t('closeForm') : t('finalizeBtn')}
          </Button>
        )}
      </div>

      {mgrOpen && p.canManagerSubmit && (
        <form
          className="space-y-3 rounded-lg border bg-card p-3"
          data-testid={`hr-appraisal-manager-form-${p.id}`}
          onSubmit={(ev: FormEvent) => {
            ev.preventDefault();
            managerSubmit.mutate();
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium">{t('step2Heading')}</span>
            <AiActionButton
              type="button"
              size="sm"
              variant="outline"
              aiModule="hr"
              className={PHONE_TARGET}
              disabled={draftAi.isPending}
              onClick={() => draftAi.mutate()}
              data-testid={`hr-appraisal-ly-draft-${p.id}`}
            >
              {draftAi.isPending ? t('lyDraftPending') : t('lyDraftBtn')}
            </AiActionButton>
          </div>
          {aiStatus && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="proposal" data-testid={`hr-appraisal-ly-badge-${p.id}`}>
                {t(`aiStatus.${aiStatus}`)}
              </Badge>
              <span>{t('lyDraftDisclaimer')}</span>
            </div>
          )}
          {draftAi.error && <ErrorText>{errorMessage(draftAi.error)}</ErrorText>}

          <div className="space-y-1">
            <Label htmlFor={`mgr-band-${p.id}`}>{t('ratingBandLabel')}</Label>
            <NativeSelect
              id={`mgr-band-${p.id}`}
              className={PHONE_SELECT}
              value={managerRatingBand}
              onChange={(ev) => setManagerRatingBand(ev.target.value as HrReviewRatingBand)}
            >
              {HR_REVIEW_RATING_BANDS.map((band) => (
                <NativeSelectOption key={band} value={band}>
                  {t(`ratingBand.${band}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1">
            <Label htmlFor={`mgr-summary-${p.id}`}>{t('managerSummaryLabel')}</Label>
            <Textarea
              id={`mgr-summary-${p.id}`}
              rows={3}
              maxLength={2000}
              required
              value={managerSummary}
              onChange={(ev) => setManagerSummary(ev.target.value)}
            />
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`mgr-strengths-${p.id}`}>{t('managerStrengthsLabel')}</Label>
              <Textarea
                id={`mgr-strengths-${p.id}`}
                rows={2}
                maxLength={2000}
                value={managerStrengths}
                onChange={(ev) => setManagerStrengths(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`mgr-growth-${p.id}`}>{t('managerGrowthLabel')}</Label>
              <Textarea
                id={`mgr-growth-${p.id}`}
                rows={2}
                maxLength={2000}
                value={managerGrowth}
                onChange={(ev) => setManagerGrowth(ev.target.value)}
              />
            </div>
          </div>

          {p.evidence.okrs.length > 0 && (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">{t('linkOkrsLabel')}</span>
              <div className="space-y-1">
                {p.evidence.okrs.map((o) => (
                  <label key={o.objectiveId} className="flex min-h-11 cursor-pointer items-center gap-2 text-xs">
                    <Checkbox
                      checked={linkedOkrs.includes(o.objectiveId)}
                      onCheckedChange={() => toggleId(linkedOkrs, o.objectiveId, setLinkedOkrs)}
                    />
                    <span>
                      {o.title} ({o.progressPct}%)
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {p.evidence.recognitions.length > 0 && (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                {t('linkRecognitionsLabel')}
              </span>
              <div className="space-y-1">
                {p.evidence.recognitions.map((r) => (
                  <label key={r.id} className="flex min-h-11 cursor-pointer items-center gap-2 text-xs">
                    <Checkbox
                      checked={linkedRecogs.includes(r.id)}
                      onCheckedChange={() => toggleId(linkedRecogs, r.id, setLinkedRecogs)}
                    />
                    <span>
                      {r.title} ({r.issuedOn})
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {managerSubmit.error && <ErrorText>{errorMessage(managerSubmit.error)}</ErrorText>}
          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              disabled={managerSubmit.isPending || managerSummary.trim() === ''}
              data-testid={`hr-appraisal-manager-submit-${p.id}`}
            >
              {managerSubmit.isPending ? t('saving') : t('managerSubmitBtn')}
            </Button>
          </div>
        </form>
      )}

      {finOpen && allowFinalize && p.canFinalize && (
        <form
          className="space-y-3 rounded-lg border bg-card p-3"
          data-testid={`hr-appraisal-finalize-form-${p.id}`}
          onSubmit={(ev: FormEvent) => {
            ev.preventDefault();
            finalize.mutate();
          }}
        >
          <div className="text-sm font-medium">{t('step3Heading')}</div>
          <p className="text-xs text-muted-foreground">{t('finalizeDisclaimer')}</p>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`fin-band-${p.id}`}>{t('finalRatingLabel')}</Label>
              <NativeSelect
                id={`fin-band-${p.id}`}
                className={PHONE_SELECT}
                value={finalRatingBand}
                onChange={(ev) => setFinalRatingBand(ev.target.value as HrReviewRatingBand)}
              >
                {HR_REVIEW_RATING_BANDS.map((band) => (
                  <NativeSelectOption key={band} value={band}>
                    {t(`ratingBand.${band}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`fin-outcome-${p.id}`}>{t('finalOutcomeLabel')}</Label>
              <NativeSelect
                id={`fin-outcome-${p.id}`}
                className={PHONE_SELECT}
                value={finalOutcome}
                onChange={(ev) => setFinalOutcome(ev.target.value as HrReviewFinalOutcome)}
              >
                {HR_REVIEW_FINAL_OUTCOMES.map((outcome) => (
                  <NativeSelectOption key={outcome} value={outcome}>
                    {t(`finalOutcome.${outcome}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor={`fin-note-${p.id}`}>{t('finalNoteLabel')}</Label>
            <Textarea
              id={`fin-note-${p.id}`}
              rows={2}
              maxLength={2000}
              value={finalNote}
              onChange={(ev) => setFinalNote(ev.target.value)}
            />
          </div>

          {finalize.error && <ErrorText>{errorMessage(finalize.error)}</ErrorText>}
          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              disabled={finalize.isPending}
              data-testid={`hr-appraisal-finalize-submit-${p.id}`}
            >
              {finalize.isPending ? t('saving') : t('finalizeSubmitBtn')}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function ParticipantDetailCard({
  p,
  allowFinalize,
  onDone,
  onOpenPerfComp,
}: {
  p: HrAppraisalParticipantView;
  allowFinalize: boolean;
  onDone: () => void;
  onOpenPerfComp?: ((participantId: string) => void) | undefined;
}) {
  const t = useTranslations('hrEmployees.appraisal');
  const tp = useTranslations('hrEmployees.appraisal.perfComp');
  return (
    <div
      className="space-y-3 rounded-lg border bg-card p-3"
      data-testid={`hr-appraisal-participant-${p.id}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-medium text-foreground">
            {p.employeeName}
            {p.departmentName ? ` - ${p.departmentName}` : ''}
          </div>
          <div className="text-xs text-muted-foreground">
            {p.cycleTitle} ({p.periodLabel})
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={STEP_BADGE[p.stepStatus]} data-testid={`hr-appraisal-step-${p.id}`}>
            {t(`step.${p.stepStatus}`)}
          </Badge>
          {p.finalRatingBand && (
            <Badge variant={BAND_BADGE[p.finalRatingBand]} data-testid={`hr-appraisal-final-band-${p.id}`}>
              {t(`ratingBand.${p.finalRatingBand}`)}
            </Badge>
          )}
          {p.finalOutcome && (
            <Badge variant="outline" data-testid={`hr-appraisal-final-outcome-${p.id}`}>
              {t(`finalOutcome.${p.finalOutcome}`)}
            </Badge>
          )}
        </div>
      </div>

      <EvidenceSummaryBox p={p} />

      {p.selfSummary && (
        <div className="space-y-1 rounded-md border bg-muted/20 p-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 font-medium">
            <span>{t('step1SummaryTitle')}</span>
            {p.selfRatingBand && (
              <Badge variant={BAND_BADGE[p.selfRatingBand]}>{t(`ratingBand.${p.selfRatingBand}`)}</Badge>
            )}
          </div>
          <p className="whitespace-pre-wrap text-foreground">{p.selfSummary}</p>
          {p.selfHighlights && (
            <p className="text-muted-foreground">
              <span className="font-medium">{t('selfHighlightsLabel')}:</span> {p.selfHighlights}
            </p>
          )}
          {p.selfChallenges && (
            <p className="text-muted-foreground">
              <span className="font-medium">{t('selfChallengesLabel')}:</span> {p.selfChallenges}
            </p>
          )}
        </div>
      )}

      {p.managerSummary && (
        <div className="space-y-1 rounded-md border bg-muted/20 p-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 font-medium">
            <span>{t('step2SummaryTitle')}</span>
            {p.managerRatingBand && (
              <Badge variant={BAND_BADGE[p.managerRatingBand]}>
                {t(`ratingBand.${p.managerRatingBand}`)}
              </Badge>
            )}
          </div>
          <p className="whitespace-pre-wrap text-foreground">{p.managerSummary}</p>
          {p.managerStrengths && (
            <p className="text-muted-foreground">
              <span className="font-medium">{t('managerStrengthsLabel')}:</span> {p.managerStrengths}
            </p>
          )}
          {p.managerGrowth && (
            <p className="text-muted-foreground">
              <span className="font-medium">{t('managerGrowthLabel')}:</span> {p.managerGrowth}
            </p>
          )}
        </div>
      )}

      {p.stepStatus === 'finalized' && p.finalNote && (
        <div className="rounded-md border bg-muted/20 p-2.5 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{t('finalNoteLabel')}:</span> {p.finalNote}
        </div>
      )}

      <ManagerAndFinalizeForms p={p} allowFinalize={allowFinalize} onDone={onDone} />

      {allowFinalize && p.stepStatus === 'finalized' && onOpenPerfComp && (
        <div className="flex flex-wrap items-center justify-end border-t border-border pt-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => onOpenPerfComp(p.id)}
            data-testid={`hr-appraisal-open-perf-comp-${p.id}`}
          >
            {tp('participantCta')}
          </Button>
        </div>
      )}
    </div>
  );
}

export function HrAppraisalCyclesPanel({
  entities,
  orgSlug,
  orgName,
  orgTaxCode,
  orgAddress,
  signEnabled = false,
}: {
  entities?: readonly LegalEntity[];
  orgSlug?: string | undefined;
  orgName?: string | null | undefined;
  orgTaxCode?: string | null | undefined;
  orgAddress?: string | null | undefined;
  signEnabled?: boolean | undefined;
}) {
  const t = useTranslations('hrEmployees.appraisal');
  const tp = useTranslations('hrEmployees.appraisal.perfComp');
  const f = useFormat();

  const [createOpen, setCreateOpen] = useState(false);
  const [perfCompOpen, setPerfCompOpen] = useState(false);
  const [perfCompParticipantId, setPerfCompParticipantId] = useState<string | undefined>(undefined);
  const [perfCompFocusNonce, setPerfCompFocusNonce] = useState(0);
  const [selectedCycleId, setSelectedCycleId] = useState<string>('');

  useEffect(() => {
    if (!perfCompOpen || perfCompFocusNonce === 0 || typeof document === 'undefined') return;
    const el = document.getElementById('hr-perf-comp-workbench');
    if (!el) return;
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    el.focus?.({ preventScroll: true });
  }, [perfCompOpen, perfCompFocusNonce]);
  const [title, setTitle] = useState('');
  const [periodLabel, setPeriodLabel] = useState(() => currentDefaultQuarter());
  const [okrQuarter, setOkrQuarter] = useState(() => currentDefaultQuarter());
  const [startsOn, setStartsOn] = useState(() => vietnamToday());
  const [endsOn, setEndsOn] = useState(() => vietnamToday());
  const [selfDueOn, setSelfDueOn] = useState('');
  const [managerDueOn, setManagerDueOn] = useState('');
  const [legalEntityId, setLegalEntityId] = useState('');
  const [openImmediately, setOpenImmediately] = useState(true);

  const cyclesQ = useQuery({
    ...orpc.hr.appraisal.cyclesList.queryOptions({ input: { status: 'all', limit: 50 } }),
    ...ONCE,
    gcTime: 0,
  });

  const cycles: readonly HrAppraisalCycleView[] = cyclesQ.data?.cycles ?? [];
  const activeCycleId =
    selectedCycleId && cycles.some((c) => c.id === selectedCycleId)
      ? selectedCycleId
      : (cycles[0]?.id ?? '');

  const participantsQ = useQuery({
    ...orpc.hr.appraisal.list.queryOptions({
      input: { cycleId: activeCycleId, limit: 100 },
    }),
    enabled: Boolean(activeCycleId),
    ...ONCE,
    gcTime: 0,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

  const createCycle = useMutation({
    mutationFn: () =>
      client.hr.appraisal.cycleCreate({
        ...(legalEntityId ? { legalEntityId } : {}),
        title: title.trim(),
        periodLabel: periodLabel.trim(),
        ...(okrQuarter.trim() ? { okrQuarter: okrQuarter.trim() } : {}),
        startsOn,
        endsOn,
        ...(selfDueOn ? { selfDueOn } : {}),
        ...(managerDueOn ? { managerDueOn } : {}),
        openImmediately,
      }),
    onSuccess: (created) => {
      setTitle('');
      setCreateOpen(false);
      setSelectedCycleId(created.id);
      void refresh();
    },
  });

  const setStatus = useMutation({
    mutationFn: (vars: { cycleId: string; status: 'open' | 'closed' }) =>
      client.hr.appraisal.cycleSetStatus(vars),
    onSuccess: () => void refresh(),
  });

  const activeCycle = cycles.find((c) => c.id === activeCycleId) ?? null;
  const participants = participantsQ.data?.participants ?? [];

  return (
    <Card id="hr-appraisal-cycles-panel" tabIndex={-1} className="mt-6 space-y-4 p-4 outline-none" data-testid="hr-appraisal-cycles-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">{t('workspaceTitle')}</h3>
          <p className="text-xs text-muted-foreground">{t('workspaceSubtitle')}</p>
        </div>
        <Button
          type="button"
          size="sm"
          className={PHONE_TARGET}
          onClick={() => setCreateOpen((v) => !v)}
          data-testid="hr-appraisal-cycle-new-btn"
        >
          {createOpen ? t('closeForm') : t('newCycleBtn')}
        </Button>
      </div>

      {createOpen && (
        <form
          className="space-y-3 rounded-lg border bg-muted/20 p-3"
          data-testid="hr-appraisal-cycle-form"
          onSubmit={(ev: FormEvent) => {
            ev.preventDefault();
            createCycle.mutate();
          }}
        >
          <div className="grid gap-3 md:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="appraisal-cycle-title">{t('cycleTitleLabel')}</Label>
              <Input
                id="appraisal-cycle-title"
                className={PHONE_TARGET}
                required
                maxLength={200}
                value={title}
                onChange={(ev) => setTitle(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="appraisal-cycle-period">{t('periodLabel')}</Label>
              <Input
                id="appraisal-cycle-period"
                className={PHONE_TARGET}
                required
                maxLength={80}
                value={periodLabel}
                onChange={(ev) => setPeriodLabel(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="appraisal-cycle-okr-quarter">{t('okrQuarterLabel')}</Label>
              <Input
                id="appraisal-cycle-okr-quarter"
                className={PHONE_TARGET}
                placeholder="2026-Q4"
                value={okrQuarter}
                onChange={(ev) => setOkrQuarter(ev.target.value)}
              />
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor="appraisal-starts-on">{t('startsOnLabel')}</Label>
              <Input
                id="appraisal-starts-on"
                type="date"
                className={PHONE_TARGET}
                required
                value={startsOn}
                onChange={(ev) => setStartsOn(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="appraisal-ends-on">{t('endsOnLabel')}</Label>
              <Input
                id="appraisal-ends-on"
                type="date"
                className={PHONE_TARGET}
                required
                value={endsOn}
                onChange={(ev) => setEndsOn(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="appraisal-self-due">{t('selfDueOnLabel')}</Label>
              <Input
                id="appraisal-self-due"
                type="date"
                className={PHONE_TARGET}
                value={selfDueOn}
                onChange={(ev) => setSelfDueOn(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="appraisal-manager-due">{t('managerDueOnLabel')}</Label>
              <Input
                id="appraisal-manager-due"
                type="date"
                className={PHONE_TARGET}
                value={managerDueOn}
                onChange={(ev) => setManagerDueOn(ev.target.value)}
              />
            </div>
          </div>

          {entities && entities.length > 1 && (
            <div className="space-y-1">
              <Label htmlFor="appraisal-cycle-le">{t('legalEntityLabel')}</Label>
              <NativeSelect
                id="appraisal-cycle-le"
                className={PHONE_SELECT}
                value={legalEntityId}
                onChange={(ev) => setLegalEntityId(ev.target.value)}
              >
                <NativeSelectOption value="">{t('defaultEntityOption')}</NativeSelectOption>
                {entities.map((ent) => (
                  <NativeSelectOption key={ent.id} value={ent.id}>
                    {ent.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs">
            <Checkbox
              checked={openImmediately}
              onCheckedChange={(checked) => setOpenImmediately(Boolean(checked))}
            />
            <span>{t('openImmediatelyLabel')}</span>
          </label>

          {createCycle.error && <ErrorText>{errorMessage(createCycle.error)}</ErrorText>}
          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              disabled={createCycle.isPending || title.trim() === ''}
              data-testid="hr-appraisal-cycle-submit-btn"
            >
              {createCycle.isPending ? t('saving') : t('createCycleBtn')}
            </Button>
          </div>
        </form>
      )}

      {cyclesQ.isPending ? (
        <TableSkeleton rows={2} />
      ) : cyclesQ.isError ? (
        <LoadError error={cyclesQ.error} refetch={cyclesQ.refetch} isFetching={cyclesQ.isFetching} />
      ) : cycles.length === 0 ? (
        <Empty title={t('cyclesEmpty')} compact />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-[240px] flex-1 space-y-1">
              <Label htmlFor="appraisal-cycle-select">{t('selectCycleLabel')}</Label>
              <NativeSelect
                id="appraisal-cycle-select"
                className={PHONE_SELECT}
                value={activeCycleId}
                onChange={(ev) => {
                  setSelectedCycleId(ev.target.value);
                  setPerfCompParticipantId(undefined);
                }}
              >
                {cycles.map((c) => (
                  <NativeSelectOption key={c.id} value={c.id}>
                    {c.title} ({c.periodLabel}) - {t(`cycleStatus.${c.status}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {activeCycle && (
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={CYCLE_BADGE[activeCycle.status]}>
                  {t(`cycleStatus.${activeCycle.status}`)}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  {t('cycleProgressSummary', {
                    finalized: f.number(activeCycle.counts.finalized),
                    total: f.number(activeCycle.counts.total),
                  })}
                </span>
                {activeCycle.status === 'draft' && (
                  <Button
                    type="button"
                    size="sm"
                    className={PHONE_TARGET}
                    disabled={setStatus.isPending}
                    onClick={() => setStatus.mutate({ cycleId: activeCycle.id, status: 'open' })}
                    data-testid="hr-appraisal-cycle-open-btn"
                  >
                    {t('openCycleBtn')}
                  </Button>
                )}
                {activeCycle.status !== 'closed' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    disabled={setStatus.isPending}
                    onClick={() => setStatus.mutate({ cycleId: activeCycle.id, status: 'closed' })}
                    data-testid="hr-appraisal-cycle-close-btn"
                  >
                    {t('closeCycleBtn')}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant={perfCompOpen ? 'outline' : 'secondary'}
                  className={PHONE_TARGET}
                  aria-expanded={perfCompOpen}
                  onClick={() => {
                    setPerfCompOpen((v) => !v);
                    if (perfCompOpen) setPerfCompParticipantId(undefined);
                  }}
                  data-testid="hr-perf-comp-workbench-toggle"
                >
                  {perfCompOpen ? tp('closeCta') : tp('entryCta')}
                </Button>
              </div>
            )}
          </div>

          {setStatus.error && <ErrorText>{errorMessage(setStatus.error)}</ErrorText>}

          {perfCompOpen && activeCycle && (
            <HrPerformanceCompWorkbench
              key={`${activeCycle.id}:${perfCompParticipantId ?? 'auto'}:${perfCompFocusNonce}`}
              cycleId={activeCycle.id}
              cycleTitle={activeCycle.title}
              entities={entities}
              orgSlug={orgSlug}
              orgName={orgName}
              orgTaxCode={orgTaxCode}
              orgAddress={orgAddress}
              signEnabled={signEnabled}
              initialSelectedParticipantId={perfCompParticipantId}
            />
          )}

          {participantsQ.isPending ? (
            <TableSkeleton rows={3} />
          ) : participantsQ.isError ? (
            <LoadError error={participantsQ.error} refetch={participantsQ.refetch} isFetching={participantsQ.isFetching} />
          ) : participants.length === 0 ? (
            <Empty title={t('participantsEmpty')} compact />
          ) : (
            <div className="space-y-3">
              {participants.map((p) => (
                <ParticipantDetailCard
                  key={p.id}
                  p={p}
                  allowFinalize={true}
                  onDone={() => void refresh()}
                  onOpenPerfComp={(participantId) => {
                    setPerfCompParticipantId(participantId);
                    setPerfCompOpen(true);
                    setPerfCompFocusNonce((n) => n + 1);
                  }}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

export function HrEmployeeAppraisalPanel({
  employeeId,
  active,
}: {
  employeeId: string;
  active: boolean;
}) {
  const t = useTranslations('hrEmployees.appraisal');
  const listQ = useQuery({
    ...orpc.hr.appraisal.list.queryOptions({ input: { employeeId, limit: 50 } }),
    ...ONCE,
    gcTime: 0,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

  return (
    <Card className="space-y-3 p-4" data-testid="hr-employee-appraisal-panel">
      <div>
        <h4 className="text-sm font-semibold">{t('employeeDrawerTitle')}</h4>
        <p className="text-xs text-muted-foreground">
          {active ? t('employeeDrawerSubtitle') : t('employeeEndedNote')}
        </p>
      </div>
      {listQ.isPending ? (
        <TableSkeleton rows={2} />
      ) : listQ.error ? (
        <LoadError error={listQ.error} refetch={listQ.refetch} isFetching={listQ.isFetching} />
      ) : (listQ.data?.participants.length ?? 0) === 0 ? (
        <Empty title={t('participantsEmpty')} compact />
      ) : (
        <div className="space-y-3">
          {listQ.data?.participants.map((p) => (
            <ParticipantDetailCard
              key={p.id}
              p={p}
              allowFinalize={true}
              onDone={() => void refresh()}
            />
          ))}
        </div>
      )}
    </Card>
  );
}

function SelfSubmitForm({
  p,
  onDone,
}: {
  p: HrAppraisalParticipantView;
  onDone: () => void;
}) {
  const t = useTranslations('hrEmployees.appraisal');
  const [selfSummary, setSelfSummary] = useState(p.selfSummary ?? '');
  const [selfHighlights, setSelfHighlights] = useState(p.selfHighlights ?? '');
  const [selfChallenges, setSelfChallenges] = useState(p.selfChallenges ?? '');
  const [selfRatingBand, setSelfRatingBand] = useState<HrReviewRatingBand>(
    p.selfRatingBand ?? 'meets',
  );

  const submit = useMutation({
    mutationFn: () =>
      client.hr.appraisal.selfSubmit({
        participantId: p.id,
        selfSummary: selfSummary.trim(),
        ...(selfHighlights.trim() ? { selfHighlights: selfHighlights.trim() } : {}),
        ...(selfChallenges.trim() ? { selfChallenges: selfChallenges.trim() } : {}),
        selfRatingBand,
      }),
    onSuccess: () => onDone(),
  });

  return (
    <form
      className="space-y-3 rounded-lg border bg-card p-3"
      data-testid={`hr-appraisal-self-form-${p.id}`}
      onSubmit={(ev: FormEvent) => {
        ev.preventDefault();
        submit.mutate();
      }}
    >
      <div className="text-sm font-medium">{t('step1Heading')}</div>
      <div className="space-y-1">
        <Label htmlFor={`self-band-${p.id}`}>{t('selfRatingLabel')}</Label>
        <NativeSelect
          id={`self-band-${p.id}`}
          className={PHONE_SELECT}
          value={selfRatingBand}
          onChange={(ev) => setSelfRatingBand(ev.target.value as HrReviewRatingBand)}
        >
          {HR_REVIEW_RATING_BANDS.map((band) => (
            <NativeSelectOption key={band} value={band}>
              {t(`ratingBand.${band}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`self-summary-${p.id}`}>{t('selfSummaryLabel')}</Label>
        <Textarea
          id={`self-summary-${p.id}`}
          rows={3}
          maxLength={2000}
          required
          value={selfSummary}
          onChange={(ev) => setSelfSummary(ev.target.value)}
        />
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`self-highlights-${p.id}`}>{t('selfHighlightsLabel')}</Label>
          <Textarea
            id={`self-highlights-${p.id}`}
            rows={2}
            maxLength={2000}
            value={selfHighlights}
            onChange={(ev) => setSelfHighlights(ev.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`self-challenges-${p.id}`}>{t('selfChallengesLabel')}</Label>
          <Textarea
            id={`self-challenges-${p.id}`}
            rows={2}
            maxLength={2000}
            value={selfChallenges}
            onChange={(ev) => setSelfChallenges(ev.target.value)}
          />
        </div>
      </div>
      {submit.error && <ErrorText>{errorMessage(submit.error)}</ErrorText>}
      <div className="flex justify-end">
        <Button
          type="submit"
          size="sm"
          className={PHONE_TARGET}
          disabled={submit.isPending || selfSummary.trim() === ''}
          data-testid={`hr-appraisal-self-submit-${p.id}`}
        >
          {submit.isPending ? t('saving') : t('selfSubmitBtn')}
        </Button>
      </div>
    </form>
  );
}

export function HrSelfAppraisalCard({
  linked,
  managesTeam,
}: {
  linked: boolean;
  managesTeam: boolean;
}) {
  const t = useTranslations('hrEmployees.appraisal');

  const selfQ = useQuery({
    ...orpc.hr.appraisal.list.queryOptions({ input: { scope: 'self', limit: 50 } }),
    enabled: linked,
    ...ONCE,
    gcTime: 0,
  });

  const teamQ = useQuery({
    ...orpc.hr.appraisal.list.queryOptions({ input: { scope: 'team', limit: 50 } }),
    enabled: managesTeam,
    ...ONCE,
    gcTime: 0,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

  const selfItems = selfQ.data?.participants ?? [];
  const teamItems = teamQ.data?.participants ?? [];

  if (!linked && !managesTeam) return null;

  return (
    <Card className="space-y-4 p-4" data-testid="hr-self-appraisal-card">
      <div>
        <h3 className="text-base font-semibold">{t('selfCardTitle')}</h3>
        <p className="text-xs text-muted-foreground">{t('selfCardSubtitle')}</p>
      </div>

      {linked && (
        <div className="space-y-3">
          <h4 className="text-sm font-medium">{t('myReviewsHeading')}</h4>
          {selfQ.isPending ? (
            <TableSkeleton rows={2} />
          ) : selfQ.isError ? (
            <LoadError error={selfQ.error} refetch={selfQ.refetch} isFetching={selfQ.isFetching} />
          ) : selfItems.length === 0 ? (
            <Empty title={t('myReviewsEmpty')} compact />
          ) : (
            <div className="space-y-3">
              {selfItems.map((p) => (
                <div
                  key={p.id}
                  className="space-y-3 rounded-lg border bg-card p-3"
                  data-testid={`hr-self-appraisal-item-${p.id}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-medium">
                        {p.cycleTitle} ({p.periodLabel})
                      </div>
                      {p.selfDueOn && (
                        <div className="text-xs text-muted-foreground">
                          {t('selfDueText', { date: p.selfDueOn })}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={STEP_BADGE[p.stepStatus]}>{t(`step.${p.stepStatus}`)}</Badge>
                      {p.finalRatingBand && (
                        <Badge variant={BAND_BADGE[p.finalRatingBand]}>
                          {t(`ratingBand.${p.finalRatingBand}`)}
                        </Badge>
                      )}
                      {p.finalOutcome && (
                        <Badge variant="outline">{t(`finalOutcome.${p.finalOutcome}`)}</Badge>
                      )}
                    </div>
                  </div>
                  <EvidenceSummaryBox p={p} />
                  {p.canSelfSubmit ? (
                    <SelfSubmitForm p={p} onDone={() => void refresh()} />
                  ) : (
                    <>
                      {p.selfSummary && (
                        <div className="rounded-md border bg-muted/20 p-2.5 text-xs">
                          <div className="font-medium">{t('step1SummaryTitle')}</div>
                          <p className="mt-1 whitespace-pre-wrap">{p.selfSummary}</p>
                        </div>
                      )}
                      {p.managerSummary && (
                        <div className="rounded-md border bg-muted/20 p-2.5 text-xs">
                          <div className="font-medium">{t('step2SummaryTitle')}</div>
                          <p className="mt-1 whitespace-pre-wrap">{p.managerSummary}</p>
                        </div>
                      )}
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {managesTeam && (
        <div className="space-y-3 border-t pt-4" data-testid="hr-manager-appraisal-queue">
          <h4 className="text-sm font-medium">{t('teamQueueHeading')}</h4>
          {teamQ.isPending ? (
            <TableSkeleton rows={2} />
          ) : teamQ.isError ? (
            <LoadError error={teamQ.error} refetch={teamQ.refetch} isFetching={teamQ.isFetching} />
          ) : teamItems.length === 0 ? (
            <Empty title={t('teamQueueEmpty')} compact />
          ) : (
            <div className="space-y-3">
              {teamItems.map((p) => (
                <ParticipantDetailCard
                  key={p.id}
                  p={p}
                  allowFinalize={false}
                  onDone={() => void refresh()}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
