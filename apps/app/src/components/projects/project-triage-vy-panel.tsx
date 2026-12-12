// SPDX-License-Identifier: AGPL-3.0-only
// @Vy Intake Triage Assist & Polite Vietnamese Acknowledgment Reply Draft panel (Wave 17F Slice 3a, Refs #8342).
// Works 100% deterministically when AI is off, paused, over budget, or for viewers (never auto-accepts or auto-sends).
// Follows Ludy a11y rules: closeLabel on DialogContent, >= 44px touch targets, clipboard guard + role="status", OKLCH tokens only.
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  ProjectIntakeReplyDraftResult,
  ProjectTriageIntakeAiState,
  ProjectTriageIntakeAssistResult,
  ProjectTriagePriority,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from '../ui.tsx';
import { client, errorMessage } from '../../lib/api.ts';

function aiStateHintKey(
  state: ProjectTriageIntakeAiState,
):
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateRefused'
  | 'stateUnavailable'
  | null {
  if (state === 'used') return null;
  if (state === 'off') return 'stateOff';
  if (state === 'paused') return 'statePaused';
  if (state === 'forbidden') return 'stateForbidden';
  if (state === 'budget') return 'stateBudget';
  if (state === 'busy') return 'stateBusy';
  if (state === 'refused') return 'stateRefused';
  return 'stateUnavailable';
}

export interface ProjectTriageVyApplyPayload {
  priority: ProjectTriagePriority;
  milestoneId: string | null;
  milestoneName: string | null;
  duplicateTaskId: string | null;
}

export interface ProjectTriageVyPanelProps {
  orgSlug: string;
  itemId: string;
  canApplyToForm: boolean;
  onApplyToAcceptForm?: ((payload: ProjectTriageVyApplyPayload) => void) | undefined;
  onSelectDuplicateTask?: ((taskId: string) => void) | undefined;
}

export function ProjectTriageVyPanel({
  orgSlug,
  itemId,
  canApplyToForm,
  onApplyToAcceptForm,
  onSelectDuplicateTask,
}: ProjectTriageVyPanelProps) {
  const t = useTranslations('projects.triage');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const subjectInputId = useId();
  const bodyTextareaId = useId();

  const [assistResult, setAssistResult] = useState<ProjectTriageIntakeAssistResult | null>(null);
  const [replyDialogOpen, setReplyDialogOpen] = useState(false);
  const [replyResult, setReplyResult] = useState<ProjectIntakeReplyDraftResult | null>(null);
  const [replyTone, setReplyTone] = useState<'polite' | 'concise'>('polite');
  const [replyLanguage, setReplyLanguage] = useState<'vi' | 'en'>(locale);
  const [replySubject, setReplySubject] = useState('');
  const [replyBody, setReplyBody] = useState('');
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const replySeqRef = useRef(0);
  const activeItemIdRef = useRef(itemId);
  activeItemIdRef.current = itemId;

  const assistMutation = useMutation({
    mutationFn: () => client.projects.triageAssist({ itemId, language: locale }),
    onSuccess: (res) => {
      if (res.itemId !== activeItemIdRef.current) return;
      setAssistResult(res);
    },
  });

  const replyMutation = useMutation({
    mutationFn: (vars: { lang: 'vi' | 'en'; tone: 'polite' | 'concise'; seq: number }) =>
      client.projects.intakeReplyDraft({
        itemId,
        language: vars.lang,
        tone: vars.tone,
        suggestedCategory: assistResult?.suggestedCategory ?? null,
      }),
    onSuccess: (res, vars) => {
      if (res.itemId !== activeItemIdRef.current || vars.seq !== replySeqRef.current) return;
      setReplyResult(res);
      setReplySubject(res.subject);
      setReplyBody(res.body);
      setCopyStatus('idle');
    },
  });

  const resetAssist = assistMutation.reset;
  const resetReply = replyMutation.reset;
  useEffect(() => {
    replySeqRef.current += 1;
    resetAssist();
    resetReply();
    setAssistResult(null);
    setReplyResult(null);
    setReplyDialogOpen(false);
    setReplySubject('');
    setReplyBody('');
    setCopyStatus('idle');
    setReplyLanguage(locale);
  }, [itemId, locale, resetAssist, resetReply]);

  const requestReplyDraft = (lang: 'vi' | 'en', tone: 'polite' | 'concise') => {
    replySeqRef.current += 1;
    replyMutation.mutate({ lang, tone, seq: replySeqRef.current });
  };

  const handleOpenReplyDialog = () => {
    setReplyDialogOpen(true);
    setCopyStatus('idle');
    requestReplyDraft(replyLanguage, replyTone);
  };

  const handleCopyReply = async () => {
    const combined = [replySubject.trim(), replyBody.trim()].filter(Boolean).join('\n\n');
    if (!combined) return;
    if (!navigator.clipboard?.writeText) {
      setCopyStatus('failed');
      return;
    }
    try {
      await navigator.clipboard.writeText(combined);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
  };

  const assistStateHint = assistResult ? aiStateHintKey(assistResult.aiState) : null;
  const replyStateHint = replyResult ? aiStateHintKey(replyResult.aiState) : null;

  return (
    <div
      className="space-y-3 rounded-xl border border-border bg-muted/20 p-3"
      data-testid="project-triage-vy-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="brand" className="text-xs" data-testid="vy-triage-brand-badge">
            {t('vyIntake.brandBadge')}
          </Badge>
          <span className="text-sm font-medium text-foreground">{t('vyIntake.heading')}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            loading={assistMutation.isPending}
            onClick={() => assistMutation.mutate()}
            data-testid="vy-triage-assist-trigger"
          >
            {t('vyIntake.assistBtn')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            loading={replyMutation.isPending && !replyDialogOpen}
            onClick={handleOpenReplyDialog}
            data-testid="vy-triage-reply-trigger"
          >
            {t('vyIntake.replyBtn')}
          </Button>
        </div>
      </div>

      {assistMutation.error && <ErrorText>{errorMessage(assistMutation.error)}</ErrorText>}

      {assistResult && (
        <div
          className="space-y-3 rounded-lg border border-border bg-background p-3 text-sm"
          data-testid="vy-triage-assist-result"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={assistResult.usedAi ? 'brand' : 'outline'}
              className="text-xs"
              data-testid="vy-triage-source-badge"
            >
              {assistResult.usedAi ? t('vyIntake.badgeAi') : t('vyIntake.badgeDeterministic')}
            </Badge>
            <Badge variant="secondary" className="text-xs" data-testid="vy-triage-category-badge">
              {t(`vyIntake.categories.${assistResult.suggestedCategory}`)}
            </Badge>
            <Badge variant="outline" className="text-xs" data-testid="vy-triage-priority-badge">
              {t('vyIntake.priorityPrefix', { priority: t(`priorities.${assistResult.suggestedPriority}`) })}
            </Badge>
            {assistResult.suggestedMilestoneName && (
              <Badge variant="outline" className="text-xs" data-testid="vy-triage-milestone-badge">
                {t('vyIntake.milestonePrefix', { milestone: assistResult.suggestedMilestoneName })}
              </Badge>
            )}
          </div>

          {assistResult.tainted && (
            <Alert data-testid="vy-triage-tainted-notice">
              <AlertDescription className="text-xs">{t('vyIntake.taintedNotice')}</AlertDescription>
            </Alert>
          )}

          {assistStateHint && (
            <p className="text-xs text-muted-foreground" data-testid="vy-triage-state-hint">
              {t(`vyIntake.${assistStateHint}`)}
            </p>
          )}

          <p className="text-xs leading-relaxed text-foreground" data-testid="vy-triage-rationale">
            {assistResult.rationale}
          </p>

          {assistResult.duplicateCandidates.length > 0 && (
            <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-2.5" data-testid="vy-triage-duplicates">
              <p className="text-xs font-medium text-foreground">{t('vyIntake.duplicatesHeading')}</p>
              <ul className="space-y-2">
                {assistResult.duplicateCandidates.map((dup) => (
                  <li key={dup.taskId} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <Link
                        to="/o/$slug/tasks/$id"
                        params={{ slug: orgSlug, id: dup.taskId }}
                        className="inline-flex min-h-11 items-center font-medium text-foreground underline hover:text-primary sm:min-h-8"
                        data-testid={`vy-triage-duplicate-link-${dup.taskId}`}
                      >
                        {dup.title}
                      </Link>
                      <p className="text-muted-foreground">{dup.reason}</p>
                    </div>
                    {canApplyToForm && onSelectDuplicateTask && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 text-xs"
                        onClick={() => onSelectDuplicateTask(dup.taskId)}
                        data-testid={`vy-triage-select-dup-${dup.taskId}`}
                      >
                        {t('vyIntake.selectDuplicateBtn')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {canApplyToForm && onApplyToAcceptForm && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="min-h-11"
                onClick={() =>
                  onApplyToAcceptForm({
                    priority: assistResult.suggestedPriority,
                    milestoneId: assistResult.suggestedMilestoneId,
                    milestoneName: assistResult.suggestedMilestoneName,
                    duplicateTaskId: assistResult.duplicateCandidates[0]?.taskId ?? null,
                  })
                }
                data-testid="vy-triage-apply-accept-btn"
              >
                {t('vyIntake.applyAcceptBtn')}
              </Button>
              <span className="text-xs text-muted-foreground">{t('vyIntake.humanConfirmHint')}</span>
            </div>
          )}
        </div>
      )}

      {/* Polite Vietnamese / English Acknowledgment Reply Draft Dialog */}
      <Dialog open={replyDialogOpen} onOpenChange={setReplyDialogOpen}>
        <DialogContent
          closeLabel={common('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
          data-testid="vy-triage-reply-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('vyIntake.replyDialogTitle')}</DialogTitle>
            <DialogDescription>{t('vyIntake.replyDialogDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {replyResult && (
                  <Badge
                    variant={replyResult.usedAi ? 'brand' : 'outline'}
                    className="text-xs"
                    data-testid="vy-reply-source-badge"
                  >
                    {replyResult.usedAi ? t('vyIntake.badgeAi') : t('vyIntake.badgeDeterministic')}
                  </Badge>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant={replyLanguage === 'vi' ? 'secondary' : 'outline'}
                  aria-pressed={replyLanguage === 'vi'}
                  disabled={replyMutation.isPending}
                  className="min-h-11 text-xs"
                  onClick={() => {
                    setReplyLanguage('vi');
                    requestReplyDraft('vi', replyTone);
                  }}
                  data-testid="vy-reply-lang-vi"
                >
                  {t('vyIntake.langVi')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={replyLanguage === 'en' ? 'secondary' : 'outline'}
                  aria-pressed={replyLanguage === 'en'}
                  disabled={replyMutation.isPending}
                  className="min-h-11 text-xs"
                  onClick={() => {
                    setReplyLanguage('en');
                    requestReplyDraft('en', replyTone);
                  }}
                  data-testid="vy-reply-lang-en"
                >
                  {t('vyIntake.langEn')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={replyTone === 'polite' ? 'secondary' : 'outline'}
                  aria-pressed={replyTone === 'polite'}
                  disabled={replyMutation.isPending}
                  className="min-h-11 text-xs"
                  onClick={() => {
                    setReplyTone('polite');
                    requestReplyDraft(replyLanguage, 'polite');
                  }}
                  data-testid="vy-reply-tone-polite"
                >
                  {t('vyIntake.tonePolite')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={replyTone === 'concise' ? 'secondary' : 'outline'}
                  aria-pressed={replyTone === 'concise'}
                  disabled={replyMutation.isPending}
                  className="min-h-11 text-xs"
                  onClick={() => {
                    setReplyTone('concise');
                    requestReplyDraft(replyLanguage, 'concise');
                  }}
                  data-testid="vy-reply-tone-concise"
                >
                  {t('vyIntake.toneConcise')}
                </Button>
              </div>
            </div>

            {replyMutation.error && <ErrorText>{errorMessage(replyMutation.error)}</ErrorText>}

            {replyResult?.tainted && (
              <Alert data-testid="vy-reply-tainted-notice">
                <AlertDescription className="text-xs">{t('vyIntake.taintedNotice')}</AlertDescription>
              </Alert>
            )}

            {replyStateHint && (
              <p className="text-xs text-muted-foreground" data-testid="vy-reply-state-hint">
                {t(`vyIntake.${replyStateHint}`)}
              </p>
            )}

            <div className="space-y-1.5">
              <Label htmlFor={subjectInputId}>{t('vyIntake.replySubjectLabel')}</Label>
              <Input
                id={subjectInputId}
                value={replySubject}
                onChange={(e) => {
                  setReplySubject(e.target.value);
                  if (copyStatus !== 'idle') setCopyStatus('idle');
                }}
                className="min-h-11"
                data-testid="vy-reply-subject-input"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={bodyTextareaId}>{t('vyIntake.replyBodyLabel')}</Label>
              <Textarea
                id={bodyTextareaId}
                rows={7}
                value={replyBody}
                onChange={(e) => {
                  setReplyBody(e.target.value);
                  if (copyStatus !== 'idle') setCopyStatus('idle');
                }}
                data-testid="vy-reply-body-textarea"
              />
            </div>

            <p className="text-xs text-muted-foreground" data-testid="vy-reply-no-autosend-note">
              {t('vyIntake.noAutoSendNote')}
            </p>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="default"
                className="min-h-11"
                disabled={replySubject.trim() === '' && replyBody.trim() === ''}
                onClick={() => void handleCopyReply()}
                data-testid="vy-reply-copy-btn"
              >
                {t('vyIntake.copyBtn')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                loading={replyMutation.isPending}
                onClick={() => requestReplyDraft(replyLanguage, replyTone)}
                data-testid="vy-reply-regenerate-btn"
              >
                {t('vyIntake.regenerateBtn')}
              </Button>
              <span role="status" className="text-xs text-muted-foreground" data-testid="vy-reply-copy-status">
                {copyStatus === 'copied'
                  ? t('vyIntake.copiedStatus')
                  : copyStatus === 'failed'
                    ? t('vyIntake.copyFailedStatus')
                    : ''}
              </span>
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setReplyDialogOpen(false)}>
              {common('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
