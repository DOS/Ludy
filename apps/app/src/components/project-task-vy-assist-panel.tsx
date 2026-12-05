// SPDX-License-Identifier: AGPL-3.0-only
// Tier 2 @Vy task coworker panel rendered inside Task Detail dialog (#6621, Refs #6617, ADR-0066 D-3).
// Non-destructive: calls orpc.projects.automations.vySuggest (metered AI, zero auto-writes), displays a tainted preview,
// and lets the user save the suggestion into project_automation_proposal for 1-click approval/rejection.
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import type {
  ProjectAutomationVyActionType,
  ProjectAutomationVySuggestResult,
  ProjectAutomationVySuggestion,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { AiActionButton } from './ai-action-button.tsx';
import { AiWrittenBadge } from './ai-written-badge.tsx';

const TASK_VY_ACTION_OPTIONS: readonly ProjectAutomationVyActionType[] = [
  'summarize_thread',
  'draft_subtasks',
  'triage_suggest',
  'draft_release_notes',
];

export function ProjectTaskVyAssistPanel({
  projectId,
  taskId,
  disabled,
}: {
  projectId: string;
  taskId: string;
  disabled?: boolean;
}) {
  const t = useTranslations('projects');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [actionType, setActionType] = useState<ProjectAutomationVyActionType>('summarize_thread');
  const [result, setResult] = useState<ProjectAutomationVySuggestResult | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const askVyMutation = useMutation({
    mutationFn: (saveProposal: boolean) =>
      orpc.projects.automations.vySuggest.call({
        projectId,
        taskId,
        actionType,
        language: locale,
        saveProposal,
        ...(saveProposal ? { idempotencyKey: crypto.randomUUID() } : {}),
      }),
    onSuccess: (next, saveProposal) => {
      setResult(next);
      if (saveProposal && next.savedProposal) {
        setSavedNotice(true);
        toast(t('automations.vyAssist.savedToast'), 'success');
        void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      } else {
        setSavedNotice(false);
      }
    },
  });

  const suggestion: ProjectAutomationVySuggestion | null = result?.ai === 'used' ? result.suggestion : null;

  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3" data-testid="task-vy-assist-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ProjectIcon name="sparkles" className="size-3.5 text-primary" />
          <span className="text-xs font-semibold text-foreground">{t('automations.vyAssist.heading')}</span>
        </div>
        {suggestion && <AiWrittenBadge actorOrigin="mcp" tainted={suggestion.tainted} />}
      </div>
      <p className="text-[11px] text-muted-foreground">{t('automations.vyAssist.hint')}</p>

      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          aria-label={t('automations.vyAssist.actionLabel')}
          value={actionType}
          onChange={(e) => {
            setActionType(e.target.value as ProjectAutomationVyActionType);
            setResult(null);
            setSavedNotice(false);
          }}
          className="h-11 min-w-48 flex-1 sm:h-9"
          disabled={disabled}
          data-testid="task-vy-assist-select"
        >
          {TASK_VY_ACTION_OPTIONS.map((opt) => (
            <NativeSelectOption key={opt} value={opt}>
              {t(`automations.proposals.actionType.${opt}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>

        <AiActionButton
          aiModule="projects"
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 sm:min-h-9"
          disabled={disabled || askVyMutation.isPending}
          onClick={() => askVyMutation.mutate(false)}
          data-testid="task-vy-assist-ask-btn"
        >
          <ProjectIcon name="sparkles" className="size-3.5" />
          <span>{askVyMutation.isPending ? t('automations.vyAssist.askingBtn') : t('automations.vyAssist.askBtn')}</span>
        </AiActionButton>
      </div>

      {askVyMutation.error && (
        <p className="text-xs text-destructive">{errorMessage(askVyMutation.error)}</p>
      )}
      {result && result.ai !== 'used' && (
        <p className="text-xs text-muted-foreground" data-testid="task-vy-assist-ai-state">
          {t(`automations.vyDraft.aiState.${result.ai}`)}
        </p>
      )}

      {suggestion && (
        <div className="space-y-2 rounded-md border border-border bg-card p-2.5 text-xs" data-testid="task-vy-assist-preview">
          {suggestion.reason && <p className="text-muted-foreground">{suggestion.reason}</p>}
          {suggestion.summaryText && <p className="whitespace-pre-wrap text-foreground">{suggestion.summaryText}</p>}
          {suggestion.releaseNotesMd && <p className="whitespace-pre-wrap text-foreground">{suggestion.releaseNotesMd}</p>}
          {suggestion.subtaskTitles && suggestion.subtaskTitles.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-foreground">
              {suggestion.subtaskTitles.map((sub, i) => (
                <li key={i}>{sub}</li>
              ))}
            </ul>
          )}
          {suggestion.triage && (
            <div className="flex flex-wrap gap-1.5">
              {suggestion.triage.priority && <Badge variant="outline">{suggestion.triage.priority}</Badge>}
              {suggestion.triage.issueType && <Badge variant="secondary">{suggestion.triage.issueType}</Badge>}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              className="min-h-11 sm:min-h-9"
              disabled={disabled || askVyMutation.isPending || savedNotice}
              onClick={() => askVyMutation.mutate(true)}
              data-testid="task-vy-assist-save-queue-btn"
            >
              <ProjectIcon name="check" className="size-3.5" />
              <span>{t('automations.vyAssist.saveQueueBtn')}</span>
            </Button>
            {savedNotice && <span className="text-muted-foreground">{t('automations.vyAssist.approveNowHint')}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
