// SPDX-License-Identifier: AGPL-3.0-only
// Wave 13 Slice 3 (#6621, Refs #6617; plan §2.3, ADR-0066 D-3) + Wave 15A Slice 1 (Refs #7007):
// Projects Automations & @Vy Dialog wrapping the reusable ProjectAutomationStudio.
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  PROJECT_AUTOMATION_RULES_ENABLED_MAX,
  type ProjectColumn,
  type ProjectCustomField,
  type ProjectLabel,
  type ProjectMilestone,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { orpc } from '../lib/api.ts';
import {
  ProjectAutomationStudio,
  type AutomationsTab,
  type ProjectAutomationCycleOption,
  type ProjectAutomationMemberOption,
} from './project-automation-studio.tsx';

export {
  canSubmitDraftedAutomationRule,
  formatProposalPayloadPreview,
  ruleEnabledLimitReached,
  type AutomationsTab,
  type ProjectAutomationCycleOption,
  type ProjectAutomationMemberOption,
} from './project-automation-studio.tsx';

export function ProjectAutomationsDialog({
  open,
  onOpenChange,
  orgSlug,
  projectId,
  canManage,
  canWrite,
  columns,
  labels,
  members,
  cycles,
  customFields,
  milestones,
  initialTab = 'rules',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgSlug?: string | undefined;
  projectId: string;
  canManage: boolean;
  canWrite: boolean;
  columns: readonly ProjectColumn[];
  labels: readonly ProjectLabel[];
  members: readonly ProjectAutomationMemberOption[];
  cycles: readonly ProjectAutomationCycleOption[];
  customFields: readonly ProjectCustomField[];
  milestones: readonly ProjectMilestone[];
  initialTab?: AutomationsTab | undefined;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');

  const rulesQuery = useQuery({
    ...orpc.projects.automations.rulesList.queryOptions({ input: { projectId } }),
    enabled: open,
  });
  const proposalsQuery = useQuery({
    ...orpc.projects.automations.proposalsList.queryOptions({ input: { projectId, limit: 100 } }),
    enabled: open,
  });

  const rules = rulesQuery.data?.rules ?? [];
  const proposals = proposalsQuery.data?.proposals ?? [];
  const enabledCount = rulesQuery.data?.enabledCount ?? rules.filter((r) => r.enabled).length;
  const maxRules = rulesQuery.data?.maxRules ?? PROJECT_AUTOMATION_RULES_ENABLED_MAX;
  const pendingCount = proposals.filter((p) => p.status === 'pending').length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="project-automations-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-2">
              <ProjectIcon name="repeat" className="size-4" />
              <span>{t('automations.dialogTitle')}</span>
            </span>
            <div className="flex items-center gap-2">
              <Badge variant="outline" className="tabular-nums" data-testid="automations-cap-badge">
                {t('automations.capBadge', { count: String(enabledCount), max: String(maxRules) })}
              </Badge>
              {pendingCount > 0 && (
                <Badge variant="proposal" className="tabular-nums" data-testid="automations-pending-badge">
                  {t('automations.toolbarPendingBadge', { count: String(pendingCount) })}
                </Badge>
              )}
            </div>
          </DialogTitle>
          <DialogDescription>{t('automations.dialogDesc')}</DialogDescription>
        </DialogHeader>

        <ProjectAutomationStudio
          orgSlug={orgSlug}
          projectId={projectId}
          canManage={canManage}
          canWrite={canWrite}
          columns={columns}
          labels={labels}
          members={members}
          cycles={cycles}
          customFields={customFields}
          milestones={milestones}
          initialTab={initialTab}
          enabled={open}
        />
      </DialogContent>
    </Dialog>
  );
}
