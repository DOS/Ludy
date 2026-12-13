// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18C Slice 3 (Refs #8596, #8593): Natural-language automation rule bar with
// 4 Vietnamese/English SME example chips, AI-off deterministic fallback support,
// and clear mode badges before explicit human save.
import { useTranslations } from 'use-intl';
import type { ProjectAutomationRuleDraft, ProjectAutomationTriggerEvent } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { actionTier } from '../lib/project-automation-templates.ts';
import { AiWrittenBadge } from './ai-written-badge.tsx';

export type NlRuleDraftSource = 'ai' | 'deterministic';

export interface ProjectAutomationNlPromptChip {
  readonly id: 'sla_overdue' | 'subtasks_review' | 'intake_vy' | 'milestone_handoff';
  readonly label: { readonly vi: string; readonly en: string };
  readonly prompt: { readonly vi: string; readonly en: string };
}

export const PROJECT_AUTOMATION_NL_PROMPT_CHIPS: readonly ProjectAutomationNlPromptChip[] = [
  {
    id: 'sla_overdue',
    label: {
      vi: 'SLA quá hạn 2 ngày',
      en: 'Overdue 2 days SLA',
    },
    prompt: {
      vi: 'Khi công việc quá hạn 2 ngày thì nâng ưu tiên khẩn cấp và báo chủ dự án',
      en: 'When a task is overdue 2 days, set priority urgent and notify project owner',
    },
  },
  {
    id: 'subtasks_review',
    label: {
      vi: 'Xong hết việc con -> Chờ duyệt',
      en: 'All subtasks done -> In review',
    },
    prompt: {
      vi: 'Khi xong hết việc con thì chuyển sang chờ duyệt và báo người tạo',
      en: 'When all subtasks are done, set status in review and notify creator',
    },
  },
  {
    id: 'intake_vy',
    label: {
      vi: 'Khách gửi yêu cầu -> Báo & nhờ Vy phân loại',
      en: 'Client intake -> Notify & Vy triage',
    },
    prompt: {
      vi: 'Khi khách gửi yêu cầu mới thì báo chủ dự án và nhờ Vy phân loại',
      en: 'When a client intake request arrives, notify project owner and ask Vy to triage',
    },
  },
  {
    id: 'milestone_handoff',
    label: {
      vi: 'Hoàn thành cột mốc -> Tạo việc nghiệm thu',
      en: 'Milestone completed -> Create sign-off task',
    },
    prompt: {
      vi: 'Khi hoàn thành cột mốc thì tạo việc "Nghiệm thu và bàn giao" và báo chủ dự án',
      en: 'When a milestone is completed, create task "Sign-off and handoff" and notify project owner',
    },
  },
] as const;

export interface ProjectAutomationNlBarProps {
  formId: string;
  locale: 'vi' | 'en';
  prompt: string;
  onPromptChange: (value: string) => void;
  onSubmitPrompt: (prompt: string) => void;
  isDrafting: boolean;
  isSaving: boolean;
  draft: ProjectAutomationRuleDraft | null;
  draftSource: NlRuleDraftSource | null;
  notice: string | null;
  onSaveDraft: () => void;
  onLoadIntoBuilder: () => void;
  onDiscardDraft: () => void;
  triggerLabel: (event: ProjectAutomationTriggerEvent) => string;
}

export function ProjectAutomationNlBar({
  formId,
  locale,
  prompt,
  onPromptChange,
  onSubmitPrompt,
  isDrafting,
  isSaving,
  draft,
  draftSource,
  notice,
  onSaveDraft,
  onLoadIntoBuilder,
  onDiscardDraft,
  triggerLabel,
}: ProjectAutomationNlBarProps) {
  const t = useTranslations('projects');
  const isDeterministic = draftSource === 'deterministic';

  const handlePickChip = (chip: ProjectAutomationNlPromptChip) => {
    const nextPrompt = chip.prompt[locale];
    onPromptChange(nextPrompt);
    if (!isDrafting) {
      onSubmitPrompt(nextPrompt);
    }
  };

  return (
    <section
      className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3"
      data-testid="project-automation-nl-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ProjectIcon name="sparkles" className="size-4 text-primary" />
          <h3 className="text-sm font-semibold text-foreground">{t('automations.vyDraft.heading')}</h3>
        </div>
        <Badge variant="outline" data-testid="automations-nl-offline-badge">
          {t('automations.vyDraft.worksOfflineBadge')}
        </Badge>
      </div>
      <p className="text-xs text-muted-foreground">{t('automations.vyDraft.hint')}</p>

      <div className="space-y-1.5">
        <span className="block text-xs font-medium text-muted-foreground">{t('automations.vyDraft.examplesLabel')}</span>
        <div className="flex flex-wrap gap-1.5" data-testid="automations-nl-example-chips">
          {PROJECT_AUTOMATION_NL_PROMPT_CHIPS.map((chip) => (
            <Button
              key={chip.id}
              type="button"
              variant="outline"
              size="sm"
              className="h-auto min-h-11 whitespace-normal py-1.5 text-left text-xs sm:min-h-8"
              disabled={isDrafting}
              onClick={() => handlePickChip(chip)}
              data-testid={`automations-nl-chip-${chip.id}`}
            >
              {chip.label[locale]}
            </Button>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${formId}-vy-prompt`}>{t('automations.vyDraft.promptLabel')}</Label>
        <Textarea
          id={`${formId}-vy-prompt`}
          value={prompt}
          onChange={(e) => onPromptChange(e.target.value)}
          placeholder={t('automations.vyDraft.promptPlaceholder')}
          maxLength={1000}
          rows={2}
          data-testid="automations-vy-prompt-input"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 sm:min-h-9"
          disabled={isDrafting || prompt.trim().length === 0}
          onClick={() => onSubmitPrompt(prompt.trim())}
          data-testid="automations-vy-draft-btn"
        >
          <ProjectIcon name="sparkles" className="size-3.5" />
          <span>{isDrafting ? t('automations.vyDraft.askingBtn') : t('automations.vyDraft.askBtn')}</span>
        </Button>
        <span className="text-xs text-muted-foreground">{t('automations.vyDraft.worksOfflineHint')}</span>
      </div>

      {notice && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="automations-vy-ai-notice">
          {notice}
        </p>
      )}

      {draft && (
        <div className="space-y-2 rounded-md border border-border bg-card p-3" data-testid="automations-vy-draft-preview">
          <div className="flex flex-wrap items-center justify-between gap-2" data-testid="automations-nl-mode-hint">
            <span className="text-xs font-semibold text-foreground">
              {isDeterministic ? t('automations.vyDraft.modeDeterministicBanner') : t('automations.vyDraft.modeAiBanner')}
            </span>
            {isDeterministic ? (
              <Badge variant="secondary" data-testid="automations-nl-mode-badge">
                {t('automations.vyDraft.modeDeterministicBadge')}
              </Badge>
            ) : (
              <AiWrittenBadge actorOrigin="mcp" tainted />
            )}
          </div>
          <p className="text-sm font-medium text-foreground">{draft.name}</p>
          {draft.reason && <p className="text-xs text-muted-foreground">{draft.reason}</p>}
          <div className="flex flex-wrap gap-1.5 text-xs">
            <Badge variant="outline">{triggerLabel(draft.triggerEvent)}</Badge>
            {draft.conditions.length > 0 && (
              <Badge variant="outline">
                {t('automations.form.conditionsBadge', { count: String(draft.conditions.length) })}
              </Badge>
            )}
            {draft.actions.map((act, idx) => (
              <Badge key={idx} variant={actionTier(act.type) === 2 ? 'proposal' : 'secondary'}>
                {t(`automations.actions.${act.type}`)}
              </Badge>
            ))}
          </div>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              className="min-h-11 sm:min-h-9"
              disabled={isSaving}
              onClick={onSaveDraft}
              data-testid="automations-vy-save-draft-btn"
            >
              {t('automations.vyDraft.saveRuleBtn')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-9"
              onClick={onLoadIntoBuilder}
              data-testid="automation-vy-load-builder"
            >
              <ProjectIcon name="filters" className="size-3.5" />
              <span>{t('automations.vyDraft.loadBuilderBtn')}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 sm:min-h-9"
              onClick={onDiscardDraft}
              data-testid="automations-vy-discard-draft-btn"
            >
              {t('automations.vyDraft.discardBtn')}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
