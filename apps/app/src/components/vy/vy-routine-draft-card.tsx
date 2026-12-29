// SPDX-License-Identifier: AGPL-3.0-only
// Natural-language Vy Routine draft composer and confirmation preview card (#13556, Refs #13366).
// Allows an owner to type plain Vietnamese/English, parses via orpc.vy.routines.draftParse (pure preview,
// zero DB writes), shows an editable ProposalSurface preview card (schedule, COWORKER_ROSTER badges,
// R0/R1 auto vs R2/R3 approval guardrails, AI vs deterministic badge), and saves ONLY on explicit
// "Lưu & Bật lịch" click (calling orpc.vy.routines.create). Never auto-saves and strictly obeys
// DESIGN.md 1.1 (zero "Hỏi Ly/Dy/Uy" buttons or separate coworker chat drawers).
import { useId, useMemo, useState, type FormEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  VY_ROUTINE_DRAFT_PROMPT_MAX_CHARS,
  computeNextRoutineRunAt,
  type CoworkerKey,
  type VyRoutineDraftParseResult,
  type VyRoutineView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ClockIcon } from '@ludy/ui/components/clock-icon';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import type { CoworkerEntitlementView } from '../../lib/coworker-chat.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import {
  DEFAULT_ROUTINE_TIMEZONE,
  findUnhiredAddOnCoworkers,
  formatRoutineDateTimeInTimezone,
  isPrivateHrPulseStarter,
  resolveCoworkerDisplayName,
  resolveCoworkerReadiness,
} from '../../lib/vy-routines.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface VyRoutineDraftCardProps {
  slug: string;
  canUseVy: boolean;
  canMutateRoutines: boolean;
  wholeOrgScope: boolean;
  canManageCoworkers: boolean;
  coworkerNames: Partial<Record<CoworkerKey, string>>;
  entitlements: readonly CoworkerEntitlementView[];
  entitlementsLoaded: boolean;
  provisioningEnabled: boolean;
  onSaved?: (created: VyRoutineView) => void;
}

export function VyRoutineDraftCard({
  slug,
  canUseVy,
  canMutateRoutines,
  wholeOrgScope,
  canManageCoworkers,
  coworkerNames,
  entitlements,
  entitlementsLoaded,
  provisioningEnabled,
  onSaved,
}: VyRoutineDraftCardProps) {
  const t = useTranslations('vyWorkspace.routines');
  const tc = useTranslations('common');
  const { locale } = useLocaleSetting();
  const qc = useQueryClient();
  const idBase = useId();

  const [promptText, setPromptText] = useState('');
  const [draft, setDraft] = useState<VyRoutineDraftParseResult | null>(null);
  const [editedTitle, setEditedTitle] = useState('');
  const [editedGoalPrompt, setEditedGoalPrompt] = useState('');
  const [parseError, setParseError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const canCreateOrgWideRoutines = canUseVy && canMutateRoutines && wholeOrgScope;

  const parseMutation = useMutation(
    orpc.vy.routines.draftParse.mutationOptions({
      onSuccess: (parsed) => {
        setParseError(null);
        setSaveError(null);
        setDraft(parsed);
        setEditedTitle(parsed.title);
        setEditedGoalPrompt(parsed.goalPrompt);
      },
      onError: (err) => {
        setParseError(errorMessage(err));
      },
    }),
  );

  const createMutation = useMutation(
    orpc.vy.routines.create.mutationOptions({
      onSuccess: (created) => {
        void qc.invalidateQueries({ queryKey: orpc.vy.routines.list.key() });
        setSaveError(null);
        setDraft(null);
        setPromptText('');
        setEditedTitle('');
        setEditedGoalPrompt('');
        toast(t('draft.savedToast'), 'success');
        onSaved?.(created);
      },
      onError: (err) => {
        setSaveError(errorMessage(err));
      },
    }),
  );

  const nextRunPreview = useMemo(() => {
    if (!draft || draft.scheduleKind === 'manual' || !draft.cronExpr) return null;
    const nextDate = computeNextRoutineRunAt(draft.scheduleKind, draft.cronExpr, draft.timezone);
    return nextDate ? formatRoutineDateTimeInTimezone(nextDate.toISOString(), draft.timezone, locale) : null;
  }, [draft, locale]);

  const unhiredCoworkers = useMemo(() => {
    if (!draft) return [];
    return findUnhiredAddOnCoworkers(draft.coworkers, entitlements, provisioningEnabled);
  }, [draft, entitlements, provisioningEnabled]);

  const unhiredNames = useMemo(
    () => unhiredCoworkers.map((k) => resolveCoworkerDisplayName(k, coworkerNames)).join(', '),
    [unhiredCoworkers, coworkerNames],
  );

  const handleParseSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setParseError(null);
    const trimmed = promptText.trim();
    if (!trimmed) {
      setParseError(t('draft.errors.promptRequired'));
      return;
    }
    parseMutation.mutate({
      prompt: trimmed.slice(0, VY_ROUTINE_DRAFT_PROMPT_MAX_CHARS),
      timezone: DEFAULT_ROUTINE_TIMEZONE,
      locale,
    });
  };

  const blockedForNonAdminHr = draft !== null && isPrivateHrPulseStarter(draft) && !canManageCoworkers;

  const handleSaveDraft = () => {
    if (!draft || !canCreateOrgWideRoutines || blockedForNonAdminHr || createMutation.isPending) return;
    setSaveError(null);
    const trimmedTitle = editedTitle.trim();
    const trimmedGoal = editedGoalPrompt.trim();
    if (!trimmedTitle) {
      setSaveError(t('editor.errors.nameRequired'));
      return;
    }
    if (!trimmedGoal) {
      setSaveError(t('editor.errors.instructionRequired'));
      return;
    }
    createMutation.mutate({
      name: trimmedTitle,
      description: draft.description,
      instruction: trimmedGoal,
      starterKind: 'custom',
      scheduleKind: draft.scheduleKind,
      scheduleCron: draft.cronExpr,
      timezone: draft.timezone,
      coworkerPlan: [...draft.coworkerPlan],
      unhiredPolicy: draft.unhiredPolicy,
      maxProposalsPerRun: draft.maxProposalsPerRun,
    });
  };

  const handleCancelDraft = () => {
    if (createMutation.isPending) return;
    setDraft(null);
    setSaveError(null);
  };

  const handleUseSample = () => {
    setParseError(null);
    setPromptText(t('draft.samplePrompt'));
  };

  return (
    <section
      aria-labelledby={`${idBase}-heading`}
      data-testid="vy-routine-draft-section"
      className="space-y-3"
    >
      <Card data-testid="vy-routine-draft-composer" className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-0.5">
            <h2 id={`${idBase}-heading`} className="text-sm font-semibold text-foreground">
              {t('draft.heading')}
            </h2>
            <p className="text-xs text-muted-foreground">{t('draft.hint')}</p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!canUseVy || parseMutation.isPending}
            onClick={handleUseSample}
            data-testid="vy-routine-draft-sample-button"
            className={cn('min-h-8 text-xs text-primary', PHONE_TARGET)}
          >
            {t('draft.useSampleButton')}
          </Button>
        </div>

        <form onSubmit={handleParseSubmit} data-testid="vy-routine-draft-form" className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor={`${idBase}-prompt`} className="sr-only">
              {t('draft.promptLabel')}
            </Label>
            <Textarea
              id={`${idBase}-prompt`}
              value={promptText}
              onChange={(e) => setPromptText(e.target.value)}
              placeholder={t('draft.promptPlaceholder')}
              maxLength={VY_ROUTINE_DRAFT_PROMPT_MAX_CHARS}
              rows={2}
              disabled={!canUseVy || parseMutation.isPending}
              data-testid="vy-routine-draft-input"
              className="min-h-[68px] resize-y text-sm"
            />
          </div>

          {parseError ? (
            <div data-testid="vy-routine-draft-parse-error">
              <ErrorText>{parseError}</ErrorText>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground tabular-nums">
              {t('draft.charCount', {
                count: String(promptText.length),
                max: String(VY_ROUTINE_DRAFT_PROMPT_MAX_CHARS),
              })}
            </span>
            <Button
              type="submit"
              size="sm"
              disabled={!canUseVy || parseMutation.isPending || promptText.trim().length === 0}
              data-testid="vy-routine-draft-parse-button"
              className={cn('gap-1.5', PHONE_TARGET)}
            >
              <NavIcon name="appAi" className="size-3.5" />
              <span>{parseMutation.isPending ? t('draft.parsingButton') : t('draft.parseButton')}</span>
            </Button>
          </div>
        </form>
      </Card>

      <div role="status" aria-live="polite" className="sr-only">
        {parseMutation.isPending
          ? t('draft.parsingButton')
          : draft
            ? t('draft.previewReadyAnnouncement', { title: draft.title })
            : ''}
      </div>

      {draft ? (
        <ProposalSurface
          proposed
          data-testid="vy-routine-draft-preview"
          data-draft-source={draft.source}
          data-draft-ai-state={draft.aiState}
          className="space-y-4 p-4"
        >
          <CoworkerAttribution
            coworker="gm"
            name={resolveCoworkerDisplayName('gm', coworkerNames)}
            title={t('draft.previewTitle')}
            titleAs="h3"
            badgeLabel={
              draft.source === 'ai'
                ? t('draft.sourceAiBadge')
                : draft.aiState === 'off'
                  ? t('draft.sourceDeterministicBadge')
                  : t('draft.sourceRuleFallbackBadge')
            }
            badgeVariant={draft.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="vy-routine-draft-source-badge"
            source={
              draft.aiState === 'budget'
                ? t('draft.aiBudgetFallbackNote')
                : draft.aiState === 'busy'
                  ? t('draft.aiBusyFallbackNote')
                  : draft.aiState === 'fallback'
                    ? t('draft.aiRuleFallbackNote')
                    : draft.source === 'deterministic'
                      ? t('draft.aiOffFallbackNote')
                      : t('draft.aiPreviewNote')
            }
          />

            {/* Editable Title */}
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-draft-title`}>{t('draft.editableTitleLabel')}</Label>
              <Input
                id={`${idBase}-draft-title`}
                value={editedTitle}
                onChange={(e) => setEditedTitle(e.target.value)}
                maxLength={120}
                disabled={createMutation.isPending}
                data-testid="vy-routine-draft-title-input"
              />
            </div>

            {/* Schedule Summary */}
            <div
              data-testid="vy-routine-draft-schedule"
              className="space-y-1.5 rounded-lg border border-border/70 bg-background/80 p-3"
            >
              <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-foreground">
                <ClockIcon className="size-3.5 shrink-0 text-primary" />
                <span data-testid="vy-routine-draft-schedule-summary">{draft.scheduleSummary}</span>
                <Badge variant="secondary">{t(`scheduleKinds.${draft.scheduleKind}`)}</Badge>
                {draft.cronExpr ? (
                  <span className="font-mono text-subtle-foreground">({draft.cronExpr})</span>
                ) : null}
              </div>
              {nextRunPreview ? (
                <p className="text-xs text-muted-foreground tabular-nums">
                  {t('nextRunLabel', { time: nextRunPreview, timezone: draft.timezone })}
                </p>
              ) : null}
            </div>

            {/* Participating Coworkers (read-only badges from COWORKER_ROSTER; zero "Hỏi <name>" buttons) */}
            <div data-testid="vy-routine-draft-coworkers" className="space-y-2">
              <p className="text-xs font-medium text-foreground">{t('draft.coworkersLabel')}</p>
              <div className="flex flex-wrap items-center gap-1.5">
                {draft.coworkers.map((key) => {
                  const readiness =
                    key === 'gm'
                      ? 'active'
                      : entitlementsLoaded
                        ? resolveCoworkerReadiness(key, entitlements, provisioningEnabled)
                        : 'unhired';
                  return (
                    <Badge
                      key={key}
                      variant={readiness === 'active' ? 'brand' : readiness === 'preparing' ? 'warning' : 'outline'}
                      data-testid={`vy-routine-draft-coworker-${key}`}
                    >
                      {resolveCoworkerDisplayName(key, coworkerNames)}
                    </Badge>
                  );
                })}
              </div>

              <ul className="space-y-1 text-xs text-muted-foreground" data-testid="vy-routine-draft-steps">
                {draft.coworkerPlan.map((step) => (
                  <li key={`${step.stepKey}-${step.domainRead}`} className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">
                      {resolveCoworkerDisplayName(step.coworkerKey, coworkerNames)}:
                    </span>
                    <span>{t(`domainReads.${step.domainRead}`)}</span>
                    {step.actionKind === 'review_task' ? (
                      <Badge variant="outline" className="text-xs">
                        {t('draft.reviewTaskTag')}
                      </Badge>
                    ) : null}
                  </li>
                ))}
              </ul>

              {entitlementsLoaded && unhiredCoworkers.length > 0 ? (
                <div
                  data-testid="vy-routine-draft-unhired-note"
                  className="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground"
                >
                  <p>{t('unhiredFallbackNote', { names: unhiredNames })}</p>
                  {canManageCoworkers ? (
                    <Link
                      to="/$slug/agents"
                      params={{ slug }}
                      data-testid="vy-routine-draft-activate-agents"
                      className={cn(
                        'mt-1 inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        PHONE_TARGET,
                      )}
                    >
                      <span>{t('activateCoworkersLink')}</span>
                      <NavIcon name="chevronRight" className="size-3" />
                    </Link>
                  ) : null}
                </div>
              ) : null}
            </div>

            {/* Safe-by-Default Guardrails (Owner Decision A2: R0/R1 auto vs R2/R3 human approval) */}
            <div
              data-testid="vy-routine-draft-guardrails"
              className="space-y-2 rounded-lg border border-border/70 bg-background/80 p-3 text-xs"
            >
              <p className="font-semibold text-foreground">{t('draft.guardrailsHeading')}</p>
              <ul className="space-y-1.5 text-muted-foreground">
                <li className="flex flex-wrap items-start gap-2">
                  <Badge variant="success" className="shrink-0">
                    R0/R1
                  </Badge>
                  <span className="min-w-0 flex-1">{t('draft.guardrailR0R1')}</span>
                </li>
                <li className="flex flex-wrap items-start gap-2">
                  <Badge variant="warning" className="shrink-0">
                    R2/R3
                  </Badge>
                  <span className="min-w-0 flex-1">{t('draft.guardrailR2R3')}</span>
                </li>
              </ul>
              <p className="text-muted-foreground">
                {t('draft.unhiredPolicySummary', {
                  policy: t(`unhiredPolicies.${draft.unhiredPolicy}`),
                })}
              </p>
            </div>

            {/* Editable Goal Prompt */}
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-draft-goal`}>{t('draft.editableGoalLabel')}</Label>
              <Textarea
                id={`${idBase}-draft-goal`}
                value={editedGoalPrompt}
                onChange={(e) => setEditedGoalPrompt(e.target.value)}
                rows={2}
                maxLength={4000}
                disabled={createMutation.isPending}
                data-testid="vy-routine-draft-goal-input"
              />
            </div>

            {saveError ? (
              <div data-testid="vy-routine-draft-save-error">
                <ErrorText>{saveError}</ErrorText>
              </div>
            ) : null}

            {!canCreateOrgWideRoutines ? (
              <p className="text-xs text-muted-foreground">{t('draft.readOnlyPreviewNotice')}</p>
            ) : null}

            {blockedForNonAdminHr ? (
              <p
                id={`${idBase}-draft-hr-admin-only`}
                data-testid="vy-routine-draft-hr-admin-only"
                className="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground"
              >
                {t('starters.weekly_hr_operations_pulse.adminOnlyNote')}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-3">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={createMutation.isPending}
                onClick={handleCancelDraft}
                data-testid="vy-routine-draft-cancel"
                className={cn(PHONE_TARGET)}
              >
                {tc('cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!canCreateOrgWideRoutines || blockedForNonAdminHr || createMutation.isPending}
                aria-describedby={blockedForNonAdminHr ? `${idBase}-draft-hr-admin-only` : undefined}
                onClick={handleSaveDraft}
                data-testid="vy-routine-draft-save"
                className={cn(PHONE_TARGET)}
              >
                {createMutation.isPending ? t('draft.savingButton') : t('draft.saveAndEnableButton')}
              </Button>
            </div>
        </ProposalSurface>
      ) : null}
    </section>
  );
}
