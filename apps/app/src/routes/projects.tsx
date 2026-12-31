// SPDX-License-Identifier: AGPL-3.0-only
// Projects list and board/list screens (/$slug/projects and /$slug/projects/$id, issue #2591, ADR-0048).
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_SORT_FIELDS,
  type FilterAst,
  type ProjectBoard,
  type ProjectBoardInput,
  type ProjectBulkCustomFieldUpdateItem,
  type ProjectColumn,
  type ProjectCustomFieldFilter,
  type ProjectCustomFieldSortDirection,
  type ProjectCycleFilter,
  type ProjectMetaField,
  type ProjectSavedViewFilters,
  type ProjectSavedViewMode,
  type ProjectSavedViewSort,
  type ProjectSortField,
  type ProjectStatus,
  type ProjectSummary,
  type ProjectTaskCard,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
  type ProjectTimelineInput,
  type SavedViewSort,
  type TaskChecklistStep,
} from '@ludy/kernel-contract';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { Suspense, lazy, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { VisibilityIcon } from '@ludy/ui/components/visibility-icon';
import { cn } from '@ludy/ui/lib/utils';
import { ProjectBoardView, type BoardColumnStatus } from '../components/project-board.tsx';
import { ProjectActiveFilterChips, type ActiveProjectFilterChip } from '../components/project-active-filters.tsx';
import { ProjectDisplayPopover } from '../components/project-display-popover.tsx';
import {
  ProjectWorkToolbar,
  resolveSavedViewDeselectState,
  type ProjectWorkViewMode,
  type WorkViewFilterSnapshot,
} from '../components/project-work-toolbar.tsx';
import { ProjectAcceptanceSignHandoff, useSignAppEnabled } from '../components/project-acceptance-sign-handoff.tsx';
import {
  ProjectCustomFieldTypedControl,
  ProjectCustomFieldsDialog,
  ProjectCustomFieldsFilterPopover,
  collectCreateCustomFieldsPayload,
  emptyCustomFieldInputDraft,
  formatCustomFieldMoneyDisplay,
  type CustomFieldInputDraft,
} from '../components/project-custom-fields-dialog.tsx';
import {
  buildProjectTasksCsv,
  downloadProjectTasksCsv,
  projectCsvFilename,
} from '../lib/project-csv-export.ts';
import { ProjectCyclesPanel } from '../components/project-cycles.tsx';
import {
  ProjectGoalsPanel,
  ProjectHeaderGoalAlignment,
  ProjectsGoalsToggleControl,
} from '../components/project-goals-panel.tsx';
import { ProjectMeetingsCard } from '../components/project-meetings-card.tsx';
import type { SourceTabKind } from '../components/project-tasks-from-source-dialog.tsx';
import { ProjectMilestonesDialog, ProjectMilestonesStrip } from '../components/project-milestones-panel.tsx';
import { ProjectBudgetPill } from '../components/projects/project-budget-card.tsx';
import { VoiceMicIcon } from '../components/projects/voice-mic-icon.tsx';
import {
  ProjectHrOkrBadge,
  useHrOkrAlignmentOptions,
} from '../components/projects/project-hr-okr-field.tsx';
import type { PortfolioHealthFilter } from '../components/projects/project-portfolio-view.tsx';
import { ProjectWeeklyStatus } from '../components/project-weekly-status.tsx';
import {
  AttachTaskDialog,
  CreateProjectDialog,
  EditProjectTaskDialog,
  ProjectSettingsDialog,
  refreshProjectQueries,
  seatOptionLabel,
} from '../components/project-task-dialog.tsx';
import { RecordNotesPanel, notesInstalled } from '../components/notes-panel.tsx';
import { ProjectBulkActionBar } from '../components/project-bulk-action-bar.tsx';
import {
  ProjectSavedViewsBar,
  resolveSavedViewIssueTypes,
  resolveSavedViewPriorities,
  type ProjectSavedViewState,
} from '../components/project-saved-views-bar.tsx';
import { TaskFilterBar } from '../components/task-filter-bar.tsx';
import { taskRevisionPrecondition } from '../components/task-checklist.tsx';
import { Empty, ErrorText, ListSkeleton, LoadError, PageHeader, PageSkeleton } from '../components/ui.tsx';
import { ViewTabs, type ViewState } from '../components/view-tabs.tsx';

const LazyProjectSpreadsheetView = lazy(() =>
  import('../components/projects/project-spreadsheet-view.tsx').then((m) => ({
    default: m.ProjectSpreadsheetView,
  })),
);
const LazyProjectShortcutsDialog = lazy(() =>
  import('../components/project-shortcuts-dialog.tsx').then((m) => ({
    default: m.ProjectShortcutsDialog,
  })),
);
const LazyProjectTimelineView = lazy(() =>
  import('../components/project-timeline.tsx').then((m) => ({
    default: m.ProjectTimelineView,
  })),
);
const LazyProjectCalendarView = lazy(() =>
  import('../components/projects/project-calendar-view.tsx').then((m) => ({
    default: m.ProjectCalendarView,
  })),
);
const LazyProjectNavCustomizeDialog = lazy(() =>
  import('../components/project-nav-customize-dialog.tsx').then((m) => ({
    default: m.ProjectNavCustomizeDialog,
  })),
);
const LazyProjectColumnsDialog = lazy(() =>
  import('../components/project-columns-dialog.tsx').then((m) => ({
    default: m.ProjectColumnsDialog,
  })),
);
const LazyProjectMetaFieldsDialog = lazy(() =>
  import('../components/projects/project-meta-fields-dialog.tsx').then((m) => ({
    default: m.ProjectMetaFieldsDialog,
  })),
);
const LazyProjectAutomationStudio = lazy(() =>
  import('../components/project-automation-studio.tsx').then((m) => ({
    default: m.ProjectAutomationStudio,
  })),
);
const LazyProjectAutomationsDialog = lazy(() =>
  import('../components/project-automations-dialog.tsx').then((m) => ({
    default: m.ProjectAutomationsDialog,
  })),
);
const LazyProjectDeliveryAnalyticsPanel = lazy(() =>
  import('../components/project-delivery-analytics-panel.tsx').then((m) => ({
    default: m.ProjectDeliveryAnalyticsPanel,
  })),
);
const LazyProjectGithubSettingsDialog = lazy(() =>
  import('../components/project-github-settings.tsx').then((m) => ({
    default: m.ProjectGithubSettingsDialog,
  })),
);
const LazyCreateProjectTaskWithTemplateDialog = lazy(() =>
  import('../components/project-issue-templates-dialog.tsx').then((m) => ({
    default: m.CreateProjectTaskWithTemplateDialog,
  })),
);
const LazyProjectIssueTemplatesDialog = lazy(() =>
  import('../components/project-issue-templates-dialog.tsx').then((m) => ({
    default: m.ProjectIssueTemplatesDialog,
  })),
);
const LazyProjectPlaybooksPanel = lazy(() =>
  import('../components/projects/project-playbooks-panel.tsx').then((m) => ({
    default: m.ProjectPlaybooksPanel,
  })),
);
const LazyProjectLabelsDialog = lazy(() =>
  import('../components/project-labels-dialog.tsx').then((m) => ({
    default: m.ProjectLabelsDialog,
  })),
);
const LazyProjectPortalPanel = lazy(() =>
  import('../components/project-portal-panel.tsx').then((m) => ({
    default: m.ProjectPortalPanel,
  })),
);
const LazyProjectProofsPanel = lazy(() =>
  import('../components/projects/project-proofs-panel.tsx').then((m) => ({
    default: m.ProjectProofsPanel,
  })),
);
const LazyProjectProofVyCard = lazy(() =>
  import('../components/projects/project-proof-vy-card.tsx').then((m) => ({
    default: m.ProjectProofVyCard,
  })),
);
const LazyProjectSiteLogsPanel = lazy(() =>
  import('../components/projects/project-site-logs-panel.tsx').then((m) => ({
    default: m.ProjectSiteLogsPanel,
  })),
);
const LazyProjectSiteLogVyCard = lazy(() =>
  import('../components/projects/project-site-log-vy-card.tsx').then((m) => ({
    default: m.ProjectSiteLogVyCard,
  })),
);
const LazyProjectSnagsWarrantyPanel = lazy(() =>
  import('../components/projects/project-snags-warranty-panel.tsx').then((m) => ({
    default: m.ProjectSnagsWarrantyPanel,
  })),
);
const LazyProjectPunchHandoverPanel = lazy(() =>
  import('../components/projects/project-punch-handover-panel.tsx').then((m) => ({
    default: m.ProjectPunchHandoverPanel,
  })),
);
const LazyProjectPunchHandoverAdvisor = lazy(() =>
  import('../components/projects/project-punch-handover-advisor.tsx').then((m) => ({
    default: m.ProjectPunchHandoverAdvisor,
  })),
);
const LazyProjectEquipmentPanel = lazy(() =>
  import('../components/projects/project-equipment-panel.tsx').then((m) => ({
    default: m.ProjectEquipmentPanel,
  })),
);
const LazyProjectEquipmentAdvisorCard = lazy(() =>
  import('../components/projects/project-equipment-advisor.tsx').then((m) => ({
    default: m.ProjectEquipmentAdvisorCard,
  })),
);
const LazyProjectDrawingsPanel = lazy(() =>
  import('../components/projects/project-drawings-panel.tsx').then((m) => ({
    default: m.ProjectDrawingsPanel,
  })),
);
const LazyProjectDrawingsVyAdvisor = lazy(() =>
  import('../components/projects/project-drawings-vy-advisor.tsx').then((m) => ({
    default: m.ProjectDrawingsVyAdvisor,
  })),
);
const LazyProjectSubcontractsPanel = lazy(() =>
  import('../components/projects/project-subcontracts-panel.tsx').then((m) => ({
    default: m.ProjectSubcontractsPanel,
  })),
);
const LazyProjectSubcontractsAdvisor = lazy(() =>
  import('../components/projects/project-subcontracts-advisor.tsx').then((m) => ({
    default: m.ProjectSubcontractsAdvisor,
  })),
);
const LazyProjectMaterialReceiptsPanel = lazy(() =>
  import('../components/projects/project-material-receipts-panel.tsx').then((m) => ({
    default: m.ProjectMaterialReceiptsPanel,
  })),
);
const LazyProjectMaterialReceiptsAdvisor = lazy(() =>
  import('../components/projects/project-material-receipts-advisor.tsx').then((m) => ({
    default: m.ProjectMaterialReceiptsAdvisor,
  })),
);
const LazyProjectPortalDocReminderVyCard = lazy(() =>
  import('../components/projects/project-portal-doc-reminder-vy-card.tsx').then((m) => ({
    default: m.ProjectPortalDocReminderVyCard,
  })),
);
const LazyProjectRoadmapPanel = lazy(() =>
  import('../components/project-roadmap-panel.tsx').then((m) => ({
    default: m.ProjectRoadmapPanel,
  })),
);
const LazyProjectTriagePanel = lazy(() =>
  import('../components/project-triage-panel.tsx').then((m) => ({
    default: m.ProjectTriagePanel,
  })),
);
const LazyProjectTasksFromSourceDialog = lazy(() =>
  import('../components/project-tasks-from-source-dialog.tsx').then((m) => ({
    default: m.ProjectTasksFromSourceDialog,
  })),
);
const LazyProjectTemplateDialog = lazy(() =>
  import('../components/project-template-dialog.tsx').then((m) => ({
    default: m.ProjectTemplateDialog,
  })),
);
const LazyProjectImportDialog = lazy(() =>
  import('../components/projects/project-import-dialog.tsx').then((m) => ({
    default: m.ProjectImportDialog,
  })),
);
const LazyProjectCrmKickoffPickerDialog = lazy(() =>
  import('../components/projects/project-crm-kickoff-picker-dialog.tsx').then((m) => ({
    default: m.ProjectCrmKickoffPickerDialog,
  })),
);
const LazyVoiceTaskCaptureSheet = lazy(() =>
  import('../components/projects/voice-task-capture-sheet.tsx').then((m) => ({
    default: m.VoiceTaskCaptureSheet,
  })),
);
const LazyProjectTimeTab = lazy(() =>
  import('../components/project-time-panel.tsx').then((m) => ({
    default: m.ProjectTimeTab,
  })),
);
const LazyProjectPortfolioView = lazy(() =>
  import('../components/projects/project-portfolio-view.tsx').then((m) => ({
    default: m.ProjectPortfolioView,
  })),
);
const LazyProjectPortfolioGantt = lazy(() =>
  import('../components/projects/project-portfolio-gantt.tsx').then((m) => ({
    default: m.ProjectPortfolioGantt,
  })),
);
const LazyProjectProfitabilityView = lazy(() =>
  import('../components/projects/project-profitability-view.tsx').then((m) => ({
    default: m.ProjectProfitabilityView,
  })),
);
const LazyProjectRetainerOpsView = lazy(() =>
  import('../components/projects/project-retainer-ops-view.tsx').then((m) => ({
    default: m.ProjectRetainerOpsView,
  })),
);
const LazyProjectMarginAuditTrigger = lazy(() =>
  import('../components/projects/project-margin-audit-dialog.tsx').then((m) => ({
    default: m.ProjectMarginAuditTrigger,
  })),
);
const LazyProjectWorkloadPanel = lazy(() =>
  import('../components/project-workload-panel.tsx').then((m) => ({
    default: m.ProjectWorkloadPanel,
  })),
);
const LazyProjectCommsInboxPanel = lazy(() =>
  import('../components/projects/project-comms-workspace.tsx').then((m) => ({
    default: m.ProjectCommsInboxPanel,
  })),
);
const LazyProjectCommsWorkspace = lazy(() =>
  import('../components/projects/project-comms-workspace.tsx').then((m) => ({
    default: m.ProjectCommsWorkspace,
  })),
);
const LazyProjectHandoverPackDrawer = lazy(() =>
  import('../components/projects/project-handover-pack-drawer.tsx').then((m) => ({
    default: m.ProjectHandoverPackDrawer,
  })),
);
const LazyProjectCrmKickoffVyCard = lazy(() =>
  import('../components/projects/project-crm-kickoff-vy-card.tsx').then((m) => ({
    default: m.ProjectCrmKickoffVyCard,
  })),
);
import { useFormat } from '../i18n/provider.tsx';
import type { TaskStatus } from '../lib/agents.ts';
import { clientForOrg, errorMessage, orpc } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { useCrmAppEnabled, useMessengerAppEnabled } from '../lib/cross-app-modules.ts';
import { messengerObjectThreadPath } from '../lib/messenger.ts';
import {
  ISSUE_TYPE_ICON_NAME,
  PRIORITY_ICON_NAME,
  PROJECT_LABEL_SWATCH,
  PROJECT_LABEL_TONE,
  PROJECT_STATUSES,
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_PRIORITIES,
  boardPlaceholderForProject,
  commitBoardColumnMove,
  commitBoardStatusMove,
  createBoardMutationQueue,
  defaultProjectView,
  filterProjects,
  hasUnseatedTeamMembers,
  optimisticMoveColumn,
  optimisticMoveTask,
  optimisticReorderTask,
  parseProjectViewParam,
  projectCompletionPct,
  projectStatusVariant,
  statusFilterIncludesCancelled,
  type BoardOrderClient,
  type ProjectStatusFilter,
  type ProjectViewMode,
  type TaskPlacement,
} from '../lib/projects.ts';
import { EMPTY_PROJECT_TIME_FILTER, type ProjectTimeFilterState } from '../lib/projects-time.ts';
import { formatMetaFieldDisplayValue } from '../lib/project-meta-fields.ts';
import { toast } from '../lib/toast.ts';
import {
  EMPTY_TASK_FILTER,
  TASK_SORT_OPTIONS,
  astToTaskFilter,
  taskConditionLabel,
  taskFilterToAst,
  taskSortOfValue,
  taskSortValue,
  type TaskFilterState,
} from '../lib/task-filter.ts';
import { useProjectDisplayPrefs } from '../lib/project-display-prefs.ts';
import {
  stepActiveTaskIndex,
  useProjectBoardShortcuts,
} from '../lib/project-board-shortcuts.ts';
import type { TaskGroupSeedPatch } from '../lib/project-board-grouping.ts';
import {
  PROJECT_VIEW_SELECT_EVENT,
  clearPendingProjectView,
  notifyProjectViewSelect,
  peekPendingProjectView,
  useProjectAutomationsTabEnabled,
  useProjectNavMode,
  type ProjectViewSelectDetail,
} from '../lib/project-nav-prefs.ts';
import {
  createHoverPrefetchScheduler,
  normalizeProjectId,
  prefetchProject,
  scheduleIdleProjectWarm,
  selectIdleWarmProjectIds,
  type HoverPrefetchScheduler,
} from '../lib/projects-prefetch.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import '../styles/projects-motion.css';
import { runViewTransition } from '../lib/view-transition.ts';
import {
  applyOptimisticBulkTaskUpdate,
  applyOptimisticTaskCreate,
  applyOptimisticTaskFieldPatch,
  applyOptimisticTaskRemove,
  beginProjectBoardWave,
  cancelProjectBoardQueries,
  captureCurrentOrg,
  commitOptimisticBulkPatchBaseline,
  commitOptimisticTaskFieldBaseline,
  endProjectBoardWave,
  finishOptimisticBulkPatch,
  finishOptimisticTaskCreate,
  finishOptimisticTaskFieldPatch,
  finishOptimisticTaskRemove,
  invalidateClientProjectQueries,
  isOptimisticTaskPending,
  isSameOrgContext,
  isSameProjectOrgEpoch,
  readLatestTaskRevision,
  reconcileOptimisticTaskCreate,
  rollbackOptimisticBulkPatch,
  rollbackOptimisticTaskCreate,
  rollbackOptimisticTaskFieldPatch,
  rollbackOptimisticTaskRemove,
  serializeTaskMutation,
  updateOptimisticTaskRevision,
  type OptimisticCreateTaskContext,
  type OptimisticFieldContext,
  type OptimisticRemoveTaskContext,
} from '../lib/project-optimistic.ts';

export function boardOrderClientForOrg(
  targetSlug: string,
  createOrgClient: typeof clientForOrg = clientForOrg,
): BoardOrderClient {
  const scopedOrpc = createTanstackQueryUtils(createOrgClient(targetSlug));
  return {
    setTaskStatus: (input) => scopedOrpc.tasks.setStatus.call(input),
    reorderTask: (input) => scopedOrpc.projects.reorderTask.call(input),
    moveTaskColumn: (input) => scopedOrpc.projects.moveTaskColumn.call(input),
  };
}

function statusFilterParam(filter: ProjectStatusFilter): ProjectStatus[] | undefined {
  if (filter === 'all') return undefined;
  if (filter === 'open') return ['active', 'on_hold', 'done'];
  return [filter];
}

function ProjectCardItem({
  slug,
  project,
  goalsEnabled,
  metaFields,
}: {
  slug: string;
  project: ProjectSummary;
  goalsEnabled: boolean;
  metaFields?: readonly ProjectMetaField[] | undefined;
}) {
  const t = useTranslations('projects');
  const f = useFormat();
  const pct = projectCompletionPct(project.openTaskCount, project.doneTaskCount);
  const total = project.openTaskCount + project.doneTaskCount;
  const alignedGoals = goalsEnabled ? (project.goals ?? []) : [];
  const visibleGoals = alignedGoals.slice(0, 2);
  const overflowGoalCount = alignedGoals.length - visibleGoals.length;
  const metaFieldById = new Map((metaFields ?? []).map((mf) => [mf.id, mf]));
  const formattedMetaPills = (project.metaFieldValues ?? [])
    .map((val) => {
      const mf = metaFieldById.get(val.fieldId);
      const formatted = formatMetaFieldDisplayValue(mf, val, {
        money: f.money,
        number: f.number,
        date: f.date,
      });
      return formatted ? { val, mf, formatted } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  const visibleMetaPills = formattedMetaPills.slice(0, 4);
  const overflowMetaCount = formattedMetaPills.length - visibleMetaPills.length;

  return (
    <li className="min-w-0">
      <Link
        to="/$slug/projects/$id"
        params={{ slug, id: project.id }}
        data-testid="project-card"
        data-project-id={project.id}
        className="block h-full rounded-xl focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <Card className="flex h-full flex-col justify-between gap-3 p-4 transition-colors hover:bg-muted/35">
          <div className="space-y-2">
            <div className="flex items-start justify-between gap-2">
              <h2 className="min-w-0 break-words text-base font-semibold tracking-tight text-foreground">{project.name}</h2>
              <div className="flex shrink-0 items-center gap-1.5">
                {project.visibility === 'private' && (
                  <Badge variant="secondary" className="gap-1" data-testid="project-private-badge">
                    <VisibilityIcon shared={false} className="size-3" />
                    {t('visibility.privateBadge')}
                  </Badge>
                )}
                <Badge variant={projectStatusVariant(project.status)}>{t(`status.${project.status}`)}</Badge>
              </div>
            </div>
            {project.description && (
              <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{project.description}</p>
            )}
            {project.hrAlignment && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5" data-testid="project-card-hr-okr">
                <ProjectHrOkrBadge
                  alignment={project.hrAlignment}
                  testId={`project-card-hr-okr-${project.id}`}
                  compact
                />
              </div>
            )}
            {visibleMetaPills.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5" data-testid="project-card-meta-pills">
                {visibleMetaPills.map(({ val, formatted }) => (
                  <Badge
                    key={val.fieldId}
                    variant="outline"
                    className={cn(
                      'max-w-full gap-1 text-xs tabular-nums text-foreground',
                      formatted.option ? PROJECT_LABEL_TONE[formatted.option.colorToken] : '',
                    )}
                    data-testid={`project-card-meta-pill-${val.fieldId}`}
                  >
                    {formatted.option && (
                      <span
                        className={`size-1.5 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[formatted.option.colorToken]}`}
                        aria-hidden="true"
                      />
                    )}
                    <span className="max-w-44 truncate">{`${val.label}: ${formatted.text}`}</span>
                  </Badge>
                ))}
                {overflowMetaCount > 0 && (
                  <Badge
                    variant="secondary"
                    className="text-xs tabular-nums"
                    data-testid="project-card-meta-overflow"
                  >
                    {t('metaFields.cardOverflowBadge', { count: String(overflowMetaCount) })}
                  </Badge>
                )}
              </div>
            )}
            {visibleGoals.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5" data-testid="project-card-goals">
                {visibleGoals.map((goal) => (
                  <Badge
                    key={goal.id}
                    variant="outline"
                    className="max-w-full gap-1 border-primary/35 bg-primary/5 text-xs text-foreground"
                    data-testid={`project-card-goal-${goal.id}`}
                  >
                    <ProjectIcon name="target" className="size-3 text-primary" />
                    <span className="max-w-36 truncate">{goal.title}</span>
                    <span className="tabular-nums text-muted-foreground">{goal.computedProgressPct}%</span>
                  </Badge>
                ))}
                {overflowGoalCount > 0 && (
                  <Badge
                    variant="secondary"
                    className="text-xs tabular-nums"
                    data-testid="project-card-goals-overflow"
                  >
                    {t('goals.cardOverflowBadge', { count: String(overflowGoalCount) })}
                  </Badge>
                )}
              </div>
            )}
          </div>

          <div className="space-y-2.5 pt-1">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
                <span>
                  {t('card.openTasks', { count: String(project.openTaskCount) })} · {t('card.doneTasks', { count: String(project.doneTaskCount) })}
                </span>
                {total > 0 && <span className="font-medium text-foreground">{pct}%</span>}
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                <div
                  className={`h-full rounded-full transition-all ${pct === 100 && total > 0 ? 'bg-success' : 'bg-primary'}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-xs text-muted-foreground">
              <span className="inline-flex min-w-0 items-center gap-1 truncate">
                <ProjectIcon name="user" className="size-3.5" />
                <span className="truncate">
                  {project.ownerName ? t('card.owner', { name: project.ownerName }) : t('card.noOwner')}
                </span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-2 tabular-nums">
                {(project.memberCount > 0 || project.visibility === 'private') && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-foreground"
                    data-testid="project-member-count-pill"
                  >
                    <ProjectIcon name="users" className="size-3.5" />
                    {t('card.membersCount', { count: String(project.memberCount) })}
                  </span>
                )}
                <span>{f.date(project.updatedAt)}</span>
              </span>
            </div>
          </div>
        </Card>
      </Link>
    </li>
  );
}

export function ProjectsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const navigate = useNavigate();
  const t = useTranslations('projects');
  const f = useFormat();
  const [workspaceTab, setWorkspaceTab] = useState<'projects' | 'inbox' | 'goals' | 'workload' | 'triage' | 'roadmap'>(() => {
    if (typeof window === 'undefined' || !window.location) return 'projects';
    const tab = new URLSearchParams(window.location.search).get('tab');
    return tab === 'inbox' || tab === 'goals' || tab === 'workload' || tab === 'triage' || tab === 'roadmap' ? tab : 'projects';
  });
  const [triageNotifyPending, setTriageNotifyPending] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.location) return false;
    return new URLSearchParams(window.location.search).get('notify') === 'pending';
  });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      if (!window.location) return;
      const params = new URLSearchParams(window.location.search);
      const tab = params.get('tab');
      setWorkspaceTab(
        tab === 'inbox' || tab === 'goals' || tab === 'workload' || tab === 'triage' || tab === 'roadmap'
          ? tab
          : 'projects',
      );
      setTriageNotifyPending(params.get('notify') === 'pending');
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
    };
  }, []);
  const [projectsViewMode, setProjectsViewMode] = useState<
    'cards' | 'portfolio' | 'gantt' | 'profitability' | 'retainers'
  >(() => {
    if (typeof window === 'undefined' || !window.location) return 'cards';
    const view = new URLSearchParams(window.location.search).get('view');
    return view === 'portfolio' ||
      view === 'gantt' ||
      view === 'profitability' ||
      view === 'retainers'
      ? view
      : 'cards';
  });
  const [statusFilter, setStatusFilter] = useState<ProjectStatusFilter>('open');
  const [goalFilter, setGoalFilter] = useState('');
  const [hrOkrFilter, setHrOkrFilter] = useState(() => {
    if (typeof window === 'undefined' || !window.location) return '';
    const okr = new URLSearchParams(window.location.search).get('okr') ?? '';
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(okr) ? okr : '';
  });
  const [search, setSearch] = useState('');
  const prevProjectsSlugRef = useRef(slug);
  useEffect(() => {
    if (prevProjectsSlugRef.current !== slug) {
      prevProjectsSlugRef.current = slug;
      setHrOkrFilter('');
    }
  }, [slug]);
  const [portfolioHealth, setPortfolioHealth] = useState<PortfolioHealthFilter>('all');
  const [portfolioOwner, setPortfolioOwner] = useState('');
  const [portfolioIncludeArchived, setPortfolioIncludeArchived] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [crmKickoffOpen, setCrmKickoffOpen] = useState(false);
  const [voiceCaptureOpen, setVoiceCaptureOpen] = useState(false);
  const [metaFieldsOpen, setMetaFieldsOpen] = useState(false);
  const [settingsPopoverOpen, setSettingsPopoverOpen] = useState(false);
  const debouncedPortfolioSearch = useDebounced(search.trim(), 200);
  const projectsViewContainerRef = useRef<HTMLDivElement>(null);

  const selectProjectsViewMode = (
    nextMode: 'cards' | 'portfolio' | 'gantt' | 'profitability' | 'retainers',
  ) => {
    if (nextMode !== projectsViewMode) {
      const activeInContainer =
        typeof document !== 'undefined' &&
        projectsViewContainerRef.current !== null &&
        document.activeElement !== null &&
        projectsViewContainerRef.current.contains(document.activeElement);
      runViewTransition(
        () => {
          setProjectsViewMode(nextMode);
        },
        {
          cardMorph: false,
          focusTarget: activeInContainer ? () => projectsViewContainerRef.current : undefined,
        },
      );
    } else {
      setProjectsViewMode(nextMode);
    }
    if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function' && window.location?.href) {
      try {
        const url = new URL(window.location.href);
        if (nextMode === 'cards') {
          url.searchParams.delete('view');
        } else {
          url.searchParams.set('view', nextMode);
        }
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      } catch {
        // Ignore invalid synthetic test URLs.
      }
    }
  };

  const triageBadgeQuery = useQuery(
    orpc.projects.triage.list.queryOptions({ input: { statuses: ['pending'], limit: 1 } }),
  );
  const triagePendingCount = triageBadgeQuery.data?.counts?.pending ?? 0;
  const commsInboxBadgeQuery = useQuery(
    orpc.projects.comms.inbox.list.queryOptions({ input: { filter: 'unread', limit: 100 } }),
  );
  const commsInboxUnreadCount = commsInboxBadgeQuery.data?.unreadTotal ?? 0;

  const statuses = statusFilterParam(statusFilter);
  const goalsSettingsQuery = useQuery(orpc.projects.settings.get.queryOptions({ input: {} }));
  const activeGoalFilter = goalsSettingsQuery.data?.goalsEnabled !== false && goalFilter ? goalFilter : undefined;
  const hrOkrOptionsQuery = useHrOkrAlignmentOptions({
    enabled: workspaceTab === 'projects',
    orgSlug: slug,
  });
  const activeHrOkrFilter = hrOkrFilter || undefined;
  const query = useQuery({
    ...orpc.projects.list.queryOptions({
      input: {
        ...(statuses ? { status: statuses } : {}),
        ...(activeGoalFilter ? { goalId: activeGoalFilter } : {}),
        ...(activeHrOkrFilter ? { hrOkrObjectiveId: activeHrOkrFilter } : {}),
      },
    }),
    enabled: workspaceTab === 'projects' && projectsViewMode === 'cards',
  });
  const portfolioQuery = useQuery({
    ...orpc.projects.portfolioOverview.queryOptions({
      input: {
        ...(portfolioIncludeArchived ? { includeArchived: true } : {}),
        ...(portfolioHealth !== 'all' ? { healthStatus: portfolioHealth } : {}),
        ...(portfolioOwner ? { ownerUserId: portfolioOwner } : {}),
        ...(activeHrOkrFilter ? { hrOkrObjectiveId: activeHrOkrFilter } : {}),
        ...(debouncedPortfolioSearch ? { search: debouncedPortfolioSearch.slice(0, 120) } : {}),
      },
    }),
    enabled: workspaceTab === 'projects' && (projectsViewMode === 'portfolio' || projectsViewMode === 'gantt'),
  });
  const goalsEnabled = goalsSettingsQuery.data?.goalsEnabled ?? query.data?.goalsEnabled === true;
  const canToggleGoals = goalsSettingsQuery.data?.canToggle ?? false;
  const meQuery = useQuery(orpc.me.get.queryOptions());
  const meOrgs = Array.isArray(meQuery.data?.orgs) ? meQuery.data.orgs : undefined;
  const meRole = meOrgs?.find((o) => o.slug === slug)?.role;
  const isOrgAdmin = meRole !== undefined ? (meRole === 'owner' || meRole === 'admin') : canToggleGoals;
  const goalsFilterQuery = useQuery({
    ...orpc.projects.goal.list.queryOptions({ input: { includeArchived: false, includeHrOptions: false } }),
    enabled: goalsEnabled && workspaceTab === 'projects' && projectsViewMode === 'cards',
  });
  const filterGoals = goalsFilterQuery.data?.goals ?? [];

  const canWrite = query.data?.canWrite ?? portfolioQuery.data?.canWrite ?? false;
  const crmEnabled = useCrmAppEnabled(canWrite && workspaceTab === 'projects');
  const projects = filterProjects(query.data?.projects ?? [], search);
  const activeQueryClient = useQueryClient();
  const pageVisible = useDocumentVisible();
  const cacheEpoch = getCacheEpoch(activeQueryClient);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const visibleProjectIdsRef = useRef<ReadonlySet<string>>(new Set());
  visibleProjectIdsRef.current = useMemo(() => {
    const ids = new Set<string>();
    for (const project of projects) {
      const normalized = normalizeProjectId(project.id);
      if (normalized) ids.add(normalized);
    }
    return ids;
  }, [projects]);
  const pendingPrefetchRef = useRef<{ id: string; org: string; epoch: number } | null>(null);
  const prefetchSchedulerRef = useRef<HoverPrefetchScheduler | null>(null);
  const listResetKey = `${statusFilter}|${activeGoalFilter ?? ''}|${activeHrOkrFilter ?? ''}|${search.trim()}`;

  const triggerProjectPrefetch = useCallback(
    (
      projectId: string,
      expectedOrg: string,
      expectedEpoch: number,
      opts?: { ignoreInvalidatedWithinStaleTime?: boolean | undefined },
    ) => {
      const normalizedId = normalizeProjectId(projectId);
      if (!normalizedId) return Promise.resolve();
      if (!expectedOrg || activeSlugRef.current !== expectedOrg) return Promise.resolve();
      if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return Promise.resolve();
      return prefetchProject(
        {
          queryClient: activeQueryClient,
          orgSlug: expectedOrg,
          getCurrentOrg: () => {
            if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return null;
            return captureCurrentOrg();
          },
          getQueryOptions: (id) => orpc.projects.get.queryOptions({ input: { id } }),
          getEpoch: () => getCacheEpoch(activeQueryClient),
          ignoreInvalidatedWithinStaleTime: opts?.ignoreInvalidatedWithinStaleTime,
        },
        normalizedId,
      );
    },
    [activeQueryClient],
  );

  useEffect(() => {
    const scheduler = createHoverPrefetchScheduler((projectId) => {
      const pending = pendingPrefetchRef.current;
      pendingPrefetchRef.current = null;
      if (!pending || pending.id !== projectId) return;
      void triggerProjectPrefetch(projectId, pending.org, pending.epoch);
    });
    prefetchSchedulerRef.current = scheduler;
    return () => {
      pendingPrefetchRef.current = null;
      scheduler.dispose();
      if (prefetchSchedulerRef.current === scheduler) {
        prefetchSchedulerRef.current = null;
      }
    };
  }, [triggerProjectPrefetch]);

  const scheduleProjectPrefetch = useCallback(
    (projectId: string) => {
      const normalizedId = normalizeProjectId(projectId);
      if (!normalizedId || !visibleProjectIdsRef.current.has(normalizedId)) return;
      const originOrg = activeSlugRef.current;
      if (!originOrg || captureCurrentOrg() !== originOrg) return;
      pendingPrefetchRef.current = {
        id: normalizedId,
        org: originOrg,
        epoch: getCacheEpoch(activeQueryClient),
      };
      prefetchSchedulerRef.current?.schedule(normalizedId);
    },
    [activeQueryClient],
  );

  const cancelProjectPrefetch = useCallback((projectId?: string) => {
    const normalizedId = projectId !== undefined ? normalizeProjectId(projectId) : undefined;
    if (projectId !== undefined && normalizedId === null) return;
    if (
      normalizedId === undefined ||
      pendingPrefetchRef.current === null ||
      pendingPrefetchRef.current.id === normalizedId
    ) {
      pendingPrefetchRef.current = null;
    }
    prefetchSchedulerRef.current?.cancel(normalizedId ?? undefined);
  }, []);

  useEffect(() => {
    pendingPrefetchRef.current = null;
    prefetchSchedulerRef.current?.cancel();
  }, [slug, cacheEpoch, workspaceTab, projectsViewMode, listResetKey]);

  const resolveProjectCardFromEvent = (
    target: EventTarget | null,
    container: HTMLElement | null,
  ): { card: HTMLElement; projectId: string } | null => {
    if (typeof Element === 'undefined' || !(target instanceof Element)) return null;
    const card = target.closest<HTMLElement>('[data-testid="project-card"][data-project-id]');
    if (!card || (container !== null && !container.contains(card))) return null;
    const projectId = normalizeProjectId(card.getAttribute('data-project-id'));
    if (!projectId || !visibleProjectIdsRef.current.has(projectId)) return null;
    return { card, projectId };
  };

  const listReadyForWarm =
    workspaceTab === 'projects' &&
    projectsViewMode === 'cards' &&
    !query.isPending &&
    !query.isFetching &&
    !query.error &&
    Array.isArray(query.data?.projects);
  const idleWarmIds = useMemo(
    () =>
      selectIdleWarmProjectIds(
        projects.filter((project) => normalizeProjectId(project.id) !== null),
      ),
    [projects],
  );
  const idleWarmKey = idleWarmIds.join(',');
  const idleWarmIdsRef = useRef(idleWarmIds);
  idleWarmIdsRef.current = idleWarmIds;

  useEffect(() => {
    if (!listReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmIdsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
    const originSlug = slug;
    const originEpoch = getCacheEpoch(activeQueryClient);
    if (!originSlug || captureCurrentOrg() !== originSlug) return;

    const handle = scheduleIdleProjectWarm({
      projectIds: targets,
      isCancelled: () => {
        if (activeSlugRef.current !== originSlug) return true;
        if (getCacheEpoch(activeQueryClient) !== originEpoch) return true;
        return captureCurrentOrg() !== originSlug;
      },
      onWarm: (targetId) =>
        triggerProjectPrefetch(targetId, originSlug, originEpoch, {
          ignoreInvalidatedWithinStaleTime: true,
        }),
    });
    return () => handle.cancel();
  }, [
    activeQueryClient,
    listReadyForWarm,
    pageVisible,
    slug,
    cacheEpoch,
    listResetKey,
    idleWarmKey,
    triggerProjectPrefetch,
  ]);

  const moneyRollups = (query.data?.metaFieldRollups ?? []).filter(
    (rollup) => rollup.fieldType === 'money' && rollup.totalsByCurrency.length > 0,
  );
  const filterTabs: readonly ProjectStatusFilter[] = ['open', ...PROJECT_STATUSES, 'all'];

  return (
    <div className="space-y-6 px-4 pt-4 pb-6 md:px-6 md:pt-5" data-testid="projects-workspace">
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          (canWrite && workspaceTab === 'projects') || canToggleGoals || (isOrgAdmin && workspaceTab === 'projects') ? (
            <div className="flex flex-wrap items-center gap-2">
              {isOrgAdmin && workspaceTab === 'projects' && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 gap-1.5 md:min-h-9"
                  onClick={() => setMetaFieldsOpen(true)}
                  data-testid="projects-meta-fields-button"
                >
                  <ProjectIcon name="tag" className="size-4 shrink-0" />
                  <span>{t('metaFields.manageButton')}</span>
                </Button>
              )}
              {canToggleGoals && (
                <Popover open={settingsPopoverOpen} onOpenChange={setSettingsPopoverOpen}>
                  <PopoverTrigger
                    data-testid="projects-settings-popover-trigger"
                    aria-label={t('detail.settingsPopoverLabel')}
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="gap-1.5 px-2.5 max-md:min-h-11 max-md:min-w-11 md:min-h-9"
                      />
                    }
                  >
                    <NavIcon name="settings" className="size-4 shrink-0" />
                    <span className="hidden sm:inline">{t('detail.settingsPopoverLabel')}</span>
                  </PopoverTrigger>
                  <PopoverContent
                    data-testid="projects-settings-popover"
                    align="end"
                    className="w-80 max-w-[calc(100vw-2rem)] p-4"
                  >
                    <ProjectsGoalsToggleControl
                      variant="inline"
                      goalsEnabled={goalsEnabled}
                      canToggle={canToggleGoals}
                      onToggled={(nextEnabled) => {
                        if (!nextEnabled) {
                          setGoalFilter('');
                          if (workspaceTab === 'goals') {
                            setWorkspaceTab('projects');
                          }
                        }
                      }}
                    />
                  </PopoverContent>
                </Popover>
              )}
              {canWrite && workspaceTab === 'projects' && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 gap-1.5 md:min-h-9"
                    onClick={() => setVoiceCaptureOpen(true)}
                    data-testid="projects-voice-capture-button"
                  >
                    <VoiceMicIcon />
                    <span>{t('voiceCapture.openBtn')}</span>
                  </Button>
                  {crmEnabled && (
                    <Button
                      variant="outline"
                      className="min-h-11 md:min-h-9"
                      onClick={() => setCrmKickoffOpen(true)}
                      data-testid="create-from-crm-quote-button"
                    >
                      <ProjectIcon name="file" />
                      {t('crmKickoff.openPickerBtn')}
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    className="min-h-11 md:min-h-9"
                    onClick={() => setImportOpen(true)}
                    data-testid="projects-import-button"
                  >
                    <ProjectIcon name="upload" />
                    {t('import.openButton')}
                  </Button>
                  <Button variant="outline" onClick={() => setTemplateOpen(true)} data-testid="create-from-template-button">
                    <ProjectIcon name="template" />
                    {t('createFromTemplate')}
                  </Button>
                  <Button onClick={() => setCreateOpen(true)} data-testid="new-project-button">
                    <ProjectIcon name="plus" />
                    {t('newProject')}
                  </Button>
                </>
              )}
            </div>
          ) : undefined
        }
      />

      <Tabs
        value={workspaceTab}
        onValueChange={(next) => {
          const nextTab = next as 'projects' | 'inbox' | 'goals' | 'workload' | 'triage' | 'roadmap';
          setWorkspaceTab(nextTab);
          if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function' && window.location?.href) {
            try {
              const url = new URL(window.location.href);
              if (nextTab === 'projects') {
                url.searchParams.delete('tab');
              } else {
                url.searchParams.set('tab', nextTab);
              }
              if (nextTab !== 'triage') {
                url.searchParams.delete('notify');
                setTriageNotifyPending(false);
              } else if (triageNotifyPending) {
                url.searchParams.set('notify', 'pending');
              }
              window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
            } catch {
              // Ignore invalid synthetic test URLs.
            }
          }
        }}
        data-testid="projects-workspace-tabs"
      >
        <TabsList aria-label={t('workspaceTabs.label')} className="flex h-auto max-w-full flex-wrap justify-start group-data-horizontal/tabs:h-auto">
          <TabsTrigger value="projects" className="min-h-11">
            {t('workspaceTabs.projects')}
          </TabsTrigger>
          <TabsTrigger value="inbox" className="min-h-11 gap-1.5" data-testid="projects-comms-inbox-tab">
            <span>{t('workspaceTabs.commsInbox')}</span>
            {commsInboxUnreadCount > 0 && (
              <Badge variant="brand" data-testid="projects-comms-inbox-tab-badge">
                {String(commsInboxUnreadCount)}
              </Badge>
            )}
          </TabsTrigger>
          {goalsEnabled && (
            <TabsTrigger value="goals" className="min-h-11" data-testid="projects-goals-tab">
              {t('workspaceTabs.goals')}
            </TabsTrigger>
          )}
          <TabsTrigger value="workload" className="min-h-11" data-testid="projects-workload-tab">
            {t('workspaceTabs.workload')}
          </TabsTrigger>
          <TabsTrigger value="triage" className="min-h-11 gap-1.5" data-testid="projects-triage-tab">
            <span>{t('workspaceTabs.triage')}</span>
            {triagePendingCount > 0 && (
              <Badge variant="secondary" data-testid="projects-triage-tab-badge">
                {triagePendingCount}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="roadmap" className="min-h-11" data-testid="projects-roadmap-tab">
            {t('workspaceTabs.roadmap')}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {workspaceTab === 'inbox' ? (
        <Suspense fallback={<ListSkeleton />}>
          <LazyProjectCommsInboxPanel orgSlug={slug} />
        </Suspense>
      ) : workspaceTab === 'goals' ? (
        <ProjectGoalsPanel orgSlug={slug} />
      ) : workspaceTab === 'workload' ? (
        <Suspense fallback={<ListSkeleton />}>
          <LazyProjectWorkloadPanel orgSlug={slug} />
        </Suspense>
      ) : workspaceTab === 'triage' ? (
        <Suspense fallback={<ListSkeleton />}>
          <LazyProjectTriagePanel
            orgSlug={slug}
            initialNotifyPending={triageNotifyPending}
            onNotifyPendingChange={(next) => {
              setTriageNotifyPending(next);
              if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function' && window.location?.href) {
                try {
                  const url = new URL(window.location.href);
                  url.searchParams.set('tab', 'triage');
                  if (next) url.searchParams.set('notify', 'pending');
                  else url.searchParams.delete('notify');
                  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
                } catch {
                  // Ignore invalid synthetic test URLs.
                }
              }
            }}
          />
        </Suspense>
      ) : workspaceTab === 'roadmap' ? (
        <Suspense fallback={<ListSkeleton />}>
          <LazyProjectRoadmapPanel orgSlug={slug} />
        </Suspense>
      ) : (
        <>
          {metaFieldsOpen && (
            <Suspense fallback={null}>
              <LazyProjectMetaFieldsDialog
                open={metaFieldsOpen}
                onOpenChange={setMetaFieldsOpen}
                orgSlug={slug}
                canManage={isOrgAdmin}
              />
            </Suspense>
          )}

          <CreateProjectDialog
            open={createOpen}
            onOpenChange={setCreateOpen}
            orgSlug={slug}
            onCreated={(projectId) => {
              void navigate({ to: '/$slug/projects/$id', params: { slug, id: projectId } });
            }}
          />

          {templateOpen && (
            <Suspense fallback={null}>
              <LazyProjectTemplateDialog
                mode="create"
                open={templateOpen}
                onOpenChange={setTemplateOpen}
                onCreated={(projectId, result) => {
                  const nav = navigate({ to: '/$slug/projects/$id', params: { slug, id: projectId } });
                  const createdSops = result?.createdSopNotes ?? [];
                  if (createdSops.length > 0) {
                    const firstSop = createdSops[0]!;
                    toast(t('templates.createdWithSopsToast', { count: createdSops.length }), 'success', {
                      holdUntil: nav,
                      action: {
                        label: t('templates.openSopAction'),
                        run: () => {
                          void navigate({ to: '/$slug/notes', params: { slug }, search: { note: firstSop.id } });
                        },
                      },
                    });
                  }
                }}
              />
            </Suspense>
          )}

          {crmEnabled && crmKickoffOpen && (
            <Suspense fallback={null}>
              <LazyProjectCrmKickoffPickerDialog
                open={crmKickoffOpen}
                onOpenChange={setCrmKickoffOpen}
                slug={slug}
              />
            </Suspense>
          )}

          {importOpen && (
            <Suspense fallback={null}>
              <LazyProjectImportDialog
                open={importOpen}
                onOpenChange={setImportOpen}
                mode="new"
                onImported={(result) => {
                  void navigate({ to: '/$slug/projects/$id', params: { slug, id: result.projectId } });
                }}
              />
            </Suspense>
          )}

          {canWrite && voiceCaptureOpen && (
            <Suspense fallback={null}>
              <LazyVoiceTaskCaptureSheet
                key={slug}
                open={voiceCaptureOpen}
                onOpenChange={setVoiceCaptureOpen}
                orgSlug={slug}
                defaultTarget="project_task"
                initialProjects={(query.data?.projects ?? [])
                  .filter((p) => p.status !== 'archived')
                  .map((p) => ({ id: p.id, name: p.name }))}
                onCreated={() => {
                  refreshProjectQueries();
                }}
              />
            </Suspense>
          )}

          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div
              className="inline-flex max-w-full flex-wrap items-center rounded-lg border border-border bg-muted/40 p-0.5"
              role="group"
              aria-label={t('viewSwitcher.label')}
              data-testid="projects-view-switcher"
            >
              <Button
                type="button"
                variant={projectsViewMode === 'cards' ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={projectsViewMode === 'cards'}
                className="min-h-11 gap-1.5 px-3 text-xs md:min-h-8"
                onClick={() => selectProjectsViewMode('cards')}
                data-testid="projects-view-cards"
              >
                <ProjectIcon name="board" className="size-3.5" />
                {t('viewSwitcher.cards')}
              </Button>
              <Button
                type="button"
                variant={projectsViewMode === 'portfolio' ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={projectsViewMode === 'portfolio'}
                className="min-h-11 gap-1.5 px-3 text-xs md:min-h-8"
                onClick={() => selectProjectsViewMode('portfolio')}
                data-testid="projects-view-portfolio"
              >
                <ProjectIcon name="list" className="size-3.5" />
                {t('viewSwitcher.portfolio')}
              </Button>
              <Button
                type="button"
                variant={projectsViewMode === 'gantt' ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={projectsViewMode === 'gantt'}
                className="min-h-11 gap-1.5 px-3 text-xs md:min-h-8"
                onClick={() => selectProjectsViewMode('gantt')}
                data-testid="projects-view-gantt"
              >
                <ProjectIcon name="calendar" className="size-3.5" />
                {t('viewSwitcher.gantt')}
              </Button>
              <Button
                type="button"
                variant={projectsViewMode === 'profitability' ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={projectsViewMode === 'profitability'}
                className="min-h-11 gap-1.5 px-3 text-xs md:min-h-8"
                onClick={() => selectProjectsViewMode('profitability')}
                data-testid="projects-view-profitability"
              >
                <ProjectIcon name="trendingUp" className="size-3.5" />
                {t('viewSwitcher.profitability')}
              </Button>
              <Button
                type="button"
                variant={projectsViewMode === 'retainers' ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={projectsViewMode === 'retainers'}
                className="min-h-11 gap-1.5 px-3 text-xs md:min-h-8"
                onClick={() => selectProjectsViewMode('retainers')}
                data-testid="projects-view-retainers"
              >
                <ProjectIcon name="repeat" className="size-3.5" />
                {t('viewSwitcher.retainers')}
              </Button>
            </div>

            {projectsViewMode === 'cards' && (
              <div className="flex w-full min-w-0 max-w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center">
                <Tabs
                  value={statusFilter}
                  onValueChange={(next) => setStatusFilter(next as ProjectStatusFilter)}
                  className="min-w-0 max-w-full overflow-x-auto"
                >
                  <TabsList aria-label={t('filters.label')}>
                    {filterTabs.map((tab) => (
                      <TabsTrigger key={tab} value={tab}>
                        {t(`filters.${tab}`)}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
                {goalsEnabled && (
                  <NativeSelect
                    value={goalFilter}
                    onChange={(e) => setGoalFilter(e.target.value)}
                    aria-label={t('goals.projectFilterLabel')}
                    className="min-h-11 w-full min-w-0 max-w-full sm:w-48"
                    data-testid="projects-goal-filter"
                  >
                    <NativeSelectOption value="">{t('goals.projectFilterAll')}</NativeSelectOption>
                    {filterGoals.map((g) => (
                      <NativeSelectOption key={g.id} value={g.id}>
                        {g.quarter ? `${g.quarter} · ${g.title}` : g.title}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
                {(hrOkrOptionsQuery.objectives.length > 0 || hrOkrFilter !== '') && (
                  <NativeSelect
                    value={hrOkrFilter}
                    onChange={(e) => setHrOkrFilter(e.target.value)}
                    aria-label={t('hrOkr.filterLabel')}
                    className="w-full min-w-0 max-w-full sm:w-52 [&>select]:min-h-11 md:[&>select]:min-h-9"
                    data-testid="projects-hr-okr-filter"
                  >
                    <NativeSelectOption value="">{t('hrOkr.filterAll')}</NativeSelectOption>
                    {hrOkrFilter !== '' && !hrOkrOptionsQuery.objectives.some((obj) => obj.id === hrOkrFilter) && (
                      <NativeSelectOption value={hrOkrFilter}>{t('hrOkr.restrictedBadge')}</NativeSelectOption>
                    )}
                    {hrOkrOptionsQuery.objectives.map((obj) => (
                      <NativeSelectOption key={obj.id} value={obj.id}>
                        {`${obj.quarter} · ${obj.title}`}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
                <div className="w-full min-w-0 sm:w-64 sm:max-w-full">
                  <Input
                    type="search"
                    aria-label={t('searchLabel')}
                    placeholder={t('searchPlaceholder')}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
              </div>
            )}
          </div>

          <div ref={projectsViewContainerRef} tabIndex={-1} className="outline-none">
            {projectsViewMode === 'portfolio' ? (
            <Suspense fallback={<ListSkeleton />}>
              <LazyProjectPortfolioView
                slug={slug}
                data={portfolioQuery.data}
                isPending={portfolioQuery.isPending}
                error={portfolioQuery.error}
                isFetching={portfolioQuery.isFetching}
                refetch={() => {
                  void portfolioQuery.refetch();
                }}
                healthFilter={portfolioHealth}
                ownerFilter={portfolioOwner}
                hrOkrFilter={hrOkrFilter}
                hrOkrOptions={hrOkrOptionsQuery.objectives}
                search={search}
                includeArchived={portfolioIncludeArchived}
                onHealthFilterChange={setPortfolioHealth}
                onOwnerFilterChange={setPortfolioOwner}
                onHrOkrFilterChange={setHrOkrFilter}
                onSearchChange={setSearch}
                onIncludeArchivedChange={setPortfolioIncludeArchived}
              />
            </Suspense>
          ) : projectsViewMode === 'gantt' ? (
            <Suspense fallback={<ListSkeleton />}>
              <LazyProjectPortfolioGantt
                slug={slug}
                data={portfolioQuery.data}
                isPending={portfolioQuery.isPending}
                error={portfolioQuery.error}
                isFetching={portfolioQuery.isFetching}
                refetch={() => {
                  void portfolioQuery.refetch();
                }}
                healthFilter={portfolioHealth}
                ownerFilter={portfolioOwner}
                search={search}
                includeArchived={portfolioIncludeArchived}
                onHealthFilterChange={setPortfolioHealth}
                onOwnerFilterChange={setPortfolioOwner}
                onSearchChange={setSearch}
                onIncludeArchivedChange={setPortfolioIncludeArchived}
              />
            </Suspense>
          ) : projectsViewMode === 'profitability' ? (
            <Suspense fallback={<ListSkeleton />}>
              <LazyProjectProfitabilityView
                slug={slug}
                advisorSlot={(ctx) =>
                  ctx.canViewFinancials ? (
                    <Suspense fallback={null}>
                      <LazyProjectMarginAuditTrigger
                        slug={slug}
                        disabled={ctx.hasDateWindowError}
                        filters={{
                          ...(ctx.fromOn !== undefined && ctx.toOn !== undefined
                            ? { fromOn: ctx.fromOn, toOn: ctx.toOn }
                            : {}),
                          ...(ctx.currency !== undefined ? { currency: ctx.currency } : {}),
                          ...(ctx.includeArchived ? { includeArchived: true } : {}),
                        }}
                      />
                    </Suspense>
                  ) : null
                }
              />
            </Suspense>
          ) : projectsViewMode === 'retainers' ? (
            <Suspense fallback={<ListSkeleton />}>
              <LazyProjectRetainerOpsView slug={slug} />
            </Suspense>
          ) : query.isPending ? (
            <ListSkeleton />
          ) : query.error ? (
            <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />
          ) : projects.length === 0 ? (
            <Empty
              title={search.trim() || statusFilter !== 'open' || Boolean(activeGoalFilter) || Boolean(activeHrOkrFilter) ? t('emptyFiltered') : t('empty')}
              hint={search.trim() || statusFilter !== 'open' || Boolean(activeGoalFilter) || Boolean(activeHrOkrFilter) ? t('emptyFilteredHint') : t('emptyHint')}
              action={
                canWrite && !search.trim() && !activeGoalFilter && !activeHrOkrFilter ? (
                  <Button onClick={() => setCreateOpen(true)}>
                    <ProjectIcon name="plus" />
                    {t('newProject')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              {moneyRollups.length > 0 && (
                <Card
                  className="space-y-2 border-border bg-muted/20 p-3.5"
                  data-testid="projects-meta-rollup-bar"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-foreground">{t('metaFields.rollupBarLabel')}</p>
                    {search.trim().length > 0 && (
                      <span
                        className="text-xs text-muted-foreground"
                        data-testid="projects-meta-rollup-search-note"
                      >
                        {t('metaFields.rollupSearchNote')}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-3">
                    {moneyRollups.map((rollup) => (
                      <div
                        key={rollup.fieldId}
                        className="min-w-44 space-y-1 rounded-lg border border-border bg-card px-3 py-2"
                        data-testid={`projects-meta-rollup-field-${rollup.fieldId}`}
                      >
                        <p className="text-xs font-medium text-muted-foreground">{rollup.label}</p>
                        <div className="flex flex-wrap items-baseline gap-2.5">
                          {rollup.totalsByCurrency.map((entry) => {
                            const code = entry.currencyCode ?? rollup.currencyCode ?? 'VND';
                            return (
                              <div
                                key={code}
                                className="flex items-baseline gap-1.5 tabular-nums"
                                data-testid={`projects-meta-rollup-sum-${rollup.fieldId}-${code}`}
                              >
                                <span className="text-sm font-semibold text-foreground">
                                  {f.money(entry.sum, code)}
                                </span>
                                <span className="text-xs text-muted-foreground">
                                  {`(${t('metaFields.rollupProjectsCount', { count: String(entry.count) })})`}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                  {query.data?.truncated && (
                    <p
                      className="text-xs text-muted-foreground"
                      data-testid="projects-meta-rollup-truncated"
                    >
                      {t('metaFields.rollupTruncatedNote', { count: String(query.data.projects.length) })}
                    </p>
                  )}
                </Card>
              )}
              {query.data?.truncated && (
                <p className="text-xs text-muted-foreground">{t('truncated', { count: String(projects.length) })}</p>
              )}
              <ul
                className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
                data-testid="projects-list"
                onPointerOver={(e) => {
                  if (e.pointerType === 'touch') return;
                  const found = resolveProjectCardFromEvent(e.target, e.currentTarget);
                  if (!found) return;
                  if (typeof Node !== 'undefined' && e.relatedTarget instanceof Node && found.card.contains(e.relatedTarget)) {
                    return;
                  }
                  scheduleProjectPrefetch(found.projectId);
                }}
                onPointerOut={(e) => {
                  const found = resolveProjectCardFromEvent(e.target, e.currentTarget);
                  if (!found) return;
                  if (typeof Node !== 'undefined' && e.relatedTarget instanceof Node && found.card.contains(e.relatedTarget)) {
                    return;
                  }
                  cancelProjectPrefetch(found.projectId);
                }}
                onPointerLeave={() => cancelProjectPrefetch()}
                onFocus={(e) => {
                  const found = resolveProjectCardFromEvent(e.target, e.currentTarget);
                  if (!found) return;
                  if (typeof Node !== 'undefined' && e.relatedTarget instanceof Node && found.card.contains(e.relatedTarget)) {
                    return;
                  }
                  scheduleProjectPrefetch(found.projectId);
                }}
                onBlur={(e) => {
                  const found = resolveProjectCardFromEvent(e.target, e.currentTarget);
                  if (!found) return;
                  if (typeof Node !== 'undefined' && e.relatedTarget instanceof Node && found.card.contains(e.relatedTarget)) {
                    return;
                  }
                  cancelProjectPrefetch(found.projectId);
                }}
                onClickCapture={(e) => {
                  if (resolveProjectCardFromEvent(e.target, e.currentTarget)) cancelProjectPrefetch();
                }}
              >
                {projects.map((project) => (
                  <ProjectCardItem
                    key={project.id}
                    slug={slug}
                    project={project}
                    goalsEnabled={goalsEnabled}
                    metaFields={query.data?.metaFields}
                  />
                ))}
              </ul>
            </>
          )}
          </div>
        </>
      )}
    </div>
  );
}

export function countOtherProjectMembers(
  members: ReadonlyArray<{ userId: string; onProject: boolean }>,
  currentUserId: string | null,
): number | undefined {
  return currentUserId ? members.filter((m) => m.onProject && m.userId !== currentUserId).length : undefined;
}

function toggleFilterSelection<T extends string>(prev: readonly T[], value: T, checked: boolean): T[] {
  return checked ? [...new Set([...prev, value])] : prev.filter((item) => item !== value);
}

function ToolbarMultiFilterPopover<T extends string>({
  triggerTestId,
  popoverTestId,
  title,
  triggerText,
  triggerAriaLabel,
  options,
  selected,
  onToggle,
}: {
  triggerTestId: string;
  popoverTestId: string;
  title: string;
  triggerText: string;
  triggerAriaLabel?: string | undefined;
  options: ReadonlyArray<{
    value: T;
    label: string;
    testId?: string | undefined;
    leading?: ReactNode;
  }>;
  selected: readonly T[];
  onToggle: (value: T, checked: boolean) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger
        data-testid={triggerTestId}
        {...(triggerAriaLabel !== undefined ? { 'aria-label': triggerAriaLabel } : {})}
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 text-xs md:min-h-8"
          />
        }
      >
        {triggerText}
      </PopoverTrigger>
      <PopoverContent className="max-h-64 w-60 overflow-y-auto" data-testid={popoverTestId}>
        <PopoverTitle className="text-xs">{title}</PopoverTitle>
        <div className="mt-2 space-y-1">
          {options.map((option) => (
            <label
              key={option.value}
              className="flex min-h-11 cursor-pointer items-center gap-2 text-xs md:min-h-7"
            >
              <Checkbox
                checked={selected.includes(option.value)}
                {...(option.testId !== undefined ? { 'data-testid': option.testId } : {})}
                onCheckedChange={(next) => onToggle(option.value, next === true)}
              />
              {option.leading}
              <span className="truncate">{option.label}</span>
            </label>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function buildProjectSavedViewFilters({
  priorityFilters,
  issueTypeFilters,
  labelFilters,
  milestoneFilter,
  cycleFilter,
  customFieldFilters,
  positionId,
  includeCancelled,
  filters,
}: {
  priorityFilters: readonly ProjectTaskPriority[];
  issueTypeFilters: readonly ProjectTaskIssueType[];
  labelFilters: readonly string[];
  milestoneFilter: string;
  cycleFilter: ProjectCycleFilter;
  customFieldFilters?: readonly ProjectCustomFieldFilter[];
  positionId: string;
  includeCancelled: boolean;
  filters: FilterAst;
}): ProjectSavedViewFilters {
  const uniquePriorities = [...new Set(priorityFilters)];
  const uniqueIssueTypes = [...new Set(issueTypeFilters)];
  const uniqueLabelIds = [...new Set(labelFilters)];
  const singlePriority = uniquePriorities.length === 1 ? uniquePriorities[0] : undefined;
  const singleIssueType = uniqueIssueTypes.length === 1 ? uniqueIssueTypes[0] : undefined;

  return {
    ...(singlePriority !== undefined
      ? { priority: singlePriority }
      : uniquePriorities.length > 1
        ? { priorities: uniquePriorities }
        : {}),
    ...(singleIssueType !== undefined
      ? { issueType: singleIssueType }
      : uniqueIssueTypes.length > 1
        ? { issueTypes: uniqueIssueTypes }
        : {}),
    ...(uniqueLabelIds.length > 0 ? { labelIds: uniqueLabelIds } : {}),
    ...(milestoneFilter ? { milestoneId: milestoneFilter } : {}),
    ...(cycleFilter.mode !== 'all' ? { cycleFilter } : {}),
    ...(customFieldFilters && customFieldFilters.length > 0 ? { customFields: [...customFieldFilters] } : {}),
    ...(positionId ? { positionId } : {}),
    ...(includeCancelled ? { includeCancelled: true } : {}),
    ...(filters.all.length > 0 ? { bar: filters } : {}),
  };
}

export function buildProjectBoardInput({
  projectId,
  positionId,
  includeCancelled,
  cycleFilter,
  priorityFilter,
  priorityFilters,
  issueTypeFilter,
  issueTypeFilters,
  labelFilter,
  labelFilters,
  milestoneFilter,
  customFieldFilters,
  filters,
  sort,
  sortByCustomFieldId,
  sortDirection,
}: {
  projectId: string;
  positionId: string;
  includeCancelled: boolean;
  cycleFilter: ProjectCycleFilter;
  priorityFilter?: ProjectTaskPriority | '';
  priorityFilters?: readonly ProjectTaskPriority[];
  issueTypeFilter?: ProjectTaskIssueType | '';
  issueTypeFilters?: readonly ProjectTaskIssueType[];
  labelFilter?: string;
  labelFilters?: readonly string[];
  milestoneFilter?: string;
  customFieldFilters?: readonly ProjectCustomFieldFilter[];
  filters: FilterAst;
  sort: SavedViewSort | null;
  sortByCustomFieldId?: string;
  sortDirection?: ProjectCustomFieldSortDirection;
}): ProjectBoardInput {
  const effectivePriorities =
    priorityFilters && priorityFilters.length > 0
      ? [...new Set(priorityFilters)]
      : priorityFilter
        ? [priorityFilter]
        : undefined;
  const effectiveIssueTypes =
    issueTypeFilters && issueTypeFilters.length > 0
      ? [...new Set(issueTypeFilters)]
      : issueTypeFilter
        ? [issueTypeFilter]
        : undefined;
  const effectiveLabelIds =
    labelFilters && labelFilters.length > 0 ? [...new Set(labelFilters)] : undefined;
  const labelParams =
    effectiveLabelIds !== undefined
      ? { labelIds: effectiveLabelIds }
      : labelFilter
        ? { labelId: labelFilter }
        : {};

  return {
    projectId,
    ...(positionId ? { positionId } : {}),
    ...(includeCancelled ? { includeCancelled: true } : {}),
    ...(cycleFilter.mode !== 'all' ? { cycleFilter } : {}),
    ...(effectivePriorities !== undefined ? { priority: effectivePriorities } : {}),
    ...(effectiveIssueTypes !== undefined ? { issueType: effectiveIssueTypes } : {}),
    ...labelParams,
    ...(milestoneFilter ? { milestoneId: milestoneFilter } : {}),
    ...(customFieldFilters && customFieldFilters.length > 0 ? { customFields: [...customFieldFilters] } : {}),
    ...(filters.all.length > 0 ? { filters } : {}),
    ...(sort ? { sort } : {}),
    ...(sortByCustomFieldId ? { sortByCustomFieldId, sortDirection: sortDirection ?? 'asc' } : {}),
  };
}

export function buildProjectTimelineInput({
  projectId,
  positionId,
  includeCancelled,
}: {
  projectId: string;
  positionId: string;
  includeCancelled: boolean;
}): ProjectTimelineInput {
  return {
    projectId,
    ...(positionId ? { positionId } : {}),
    ...(includeCancelled ? { includeCancelled: true } : {}),
  };
}

export function resolveTimeTabTasks({
  boardFiltered,
  boardTasks,
  unfilteredTasks,
}: {
  boardFiltered: boolean;
  boardTasks: readonly ProjectTaskCard[];
  unfilteredTasks?: readonly ProjectTaskCard[] | undefined;
}): readonly ProjectTaskCard[] {
  if (unfilteredTasks !== undefined) return unfilteredTasks;
  return boardFiltered ? [] : boardTasks;
}

export function taskDetailToProjectTaskCard(detail: {
  task: {
    id: string;
    title: string;
    description: string | null;
    status: TaskStatus;
    assigneePositionId: string | null;
    parentTaskId: string | null;
    tainted: boolean;
    checkedOut: boolean;
    due: string | null;
    checklist: TaskChecklistStep[];
    revision?: number | undefined;
    createdAt: string;
  };
  comments?: readonly unknown[] | undefined;
}): ProjectTaskCard {
  const item = detail.task;
  return {
    id: item.id,
    title: item.title,
    description: item.description ?? null,
    status: item.status,
    columnId: null,
    assigneePositionId: item.assigneePositionId ?? null,
    startOn: null,
    due: item.due ?? null,
    checklist: item.checklist ?? [],
    ...(item.revision !== undefined ? { revision: item.revision } : {}),
    tainted: item.tainted,
    checkedOut: item.checkedOut,
    commentCount: detail.comments?.length ?? 0,
    createdAt: item.createdAt,
    addedAt: item.createdAt,
    parentTaskId: item.parentTaskId ?? null,
  };
}

export function ProjectDetailPage() {
  const { id } = useParams({ strict: false }) as { id?: string };
  return <ProjectDetailView key={id} />;
}

export function ProjectDetailView({
  initialView,
  initialCyclesExpanded = false,
  initialInfoDrawerOpen = false,
  initialMilestonesStripOpen = false,
}: {
  initialView?: ProjectViewMode;
  initialCyclesExpanded?: boolean;
  initialInfoDrawerOpen?: boolean;
  initialMilestonesStripOpen?: boolean;
} = {}) {
  const { slug, id } = useParams({ strict: false }) as { slug: string; id: string };
  const navigate = useNavigate();
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const tc = useTranslations('common');
  const tn = useTranslations('notes');
  const tNav = useTranslations('nav');
  const [projectNavMode] = useProjectNavMode();
  const [automationsTabEnabled] = useProjectAutomationsTabEnabled();
  const signAppEnabled = useSignAppEnabled();
  const messengerEnabled = useMessengerAppEnabled();
  const activeQueryClient = useQueryClient();
  const workViewContainerRef = useRef<HTMLDivElement>(null);

  const [initialRequestedView] = useState<ProjectViewMode | undefined>(() => {
    if (initialView !== undefined) return initialView;
    const pending = parseProjectViewParam(peekPendingProjectView(id));
    if (pending) return pending;
    if (typeof window !== 'undefined' && window.location) {
      return parseProjectViewParam(new URLSearchParams(window.location.search).get('view'));
    }
    return undefined;
  });
  const userPickedView = useRef(Boolean(initialRequestedView));
  const [view, setView] = useState<ProjectViewMode>(() => {
    if (initialRequestedView) return initialRequestedView;
    return typeof window === 'undefined' ? 'board' : defaultProjectView(window.innerWidth);
  });
  const viewRef = useRef<ProjectViewMode>(view);
  viewRef.current = view;
  const [commsChannelId, setCommsChannelId] = useState<string | null>(() => {
    if (typeof window === 'undefined' || !window.location) return null;
    return new URLSearchParams(window.location.search).get('channelId');
  });
  const [commsThreadId, setCommsThreadId] = useState<string | null>(() => {
    if (typeof window === 'undefined' || !window.location) return null;
    return new URLSearchParams(window.location.search).get('threadId');
  });
  const [commsMessageId, setCommsMessageId] = useState<string | null>(() => {
    if (typeof window === 'undefined' || !window.location) return null;
    return new URLSearchParams(window.location.search).get('messageId');
  });
  const [commsMessageFocusKey, setCommsMessageFocusKey] = useState(0);
  const [pendingOpenTaskId, setPendingOpenTaskId] = useState<string | null>(null);
  const initialUrlTaskIdRef = useRef<string | null>(
    (() => {
      if (typeof window === 'undefined' || !window.location) return null;
      const taskParam = new URLSearchParams(window.location.search).get('task') ?? '';
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskParam)
        ? taskParam.toLowerCase()
        : null;
    })(),
  );
  const initialUrlTaskHandledRef = useRef<string | null>(null);
  const [detailTriageNotifyPending, setDetailTriageNotifyPending] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.location) return false;
    return new URLSearchParams(window.location.search).get('notify') === 'pending';
  });
  const pendingOpenTaskIdRef = useRef<string | null>(null);
  useEffect(() => () => {
    pendingOpenTaskIdRef.current = null;
  }, []);
  const boardTasksRef = useRef<readonly ProjectTaskCard[]>([]);
  const [lastWorkView, setLastWorkView] = useState<ProjectWorkViewMode>(() =>
    initialRequestedView === 'list' ||
    initialRequestedView === 'table' ||
    initialRequestedView === 'calendar' ||
    initialRequestedView === 'timeline'
      ? initialRequestedView
      : 'board',
  );
  const lastWorkViewRef = useRef<ProjectWorkViewMode>(lastWorkView);
  lastWorkViewRef.current = lastWorkView;
  const [weeklyStatusOpen, setWeeklyStatusOpen] = useState(false);
  const [acceptanceOpen, setAcceptanceOpen] = useState(false);
  const [handoverPackOpen, setHandoverPackOpen] = useState(false);
  const [cyclesExpanded, setCyclesExpanded] = useState(initialCyclesExpanded);
  const [infoDrawerOpen, setInfoDrawerOpen] = useState(initialInfoDrawerOpen);
  const [milestonesStripOpen, setMilestonesStripOpen] = useState(initialMilestonesStripOpen);
  const [calendarVyPanelOpen, setCalendarVyPanelOpen] = useState(false);
  const [customizeNavOpen, setCustomizeNavOpen] = useState(false);
  const [displayPrefs, displayPrefsActions] = useProjectDisplayPrefs();
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [displayPopoverOpen, setDisplayPopoverOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [editingTaskInitialSection, setEditingTaskInitialSection] = useState<'vy' | undefined>(undefined);
  const [columnMoveRequest, setColumnMoveRequest] = useState<{ taskId: string; delta: -1 | 1; seq: number } | null>(null);
  const inlineSearchRef = useRef<HTMLInputElement>(null);
  const visibleTaskIdsRef = useRef<readonly string[]>([]);
  const columnMoveSeqRef = useRef(0);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [quickAddTitle, setQuickAddTitle] = useState('');
  const [quickAddSeatId, setQuickAddSeatId] = useState('');
  const [quickAddDue, setQuickAddDue] = useState('');
  const [quickAddPriority, setQuickAddPriority] = useState<ProjectTaskPriority>('none');
  const [quickAddCustomFields, setQuickAddCustomFields] = useState<Record<string, CustomFieldInputDraft>>({});
  const [quickAddCustomFieldErrors, setQuickAddCustomFieldErrors] = useState<Record<string, 'url' | 'money' | null>>({});
  const [positionId, setPositionId] = useState<string>('');
  const [includeCancelled, setIncludeCancelled] = useState(false);
  const [timelinePositionId, setTimelinePositionId] = useState<string>('');
  const [timelineIncludeCancelled, setTimelineIncludeCancelled] = useState(false);
  const [timeFilters, setTimeFilters] = useState<ProjectTimeFilterState>(EMPTY_PROJECT_TIME_FILTER);
  const [attachOpen, setAttachOpen] = useState(false);
  const [proposeSourceOpen, setProposeSourceOpen] = useState(false);
  const [proposeSourceTarget, setProposeSourceTarget] = useState<{
    tab: SourceTabKind;
    sourceId?: string;
    sourceTitle?: string;
  } | null>(null);
  const openProposeSource = (target: { tab: SourceTabKind; sourceId?: string; sourceTitle?: string } | null = null) => {
    setProposeSourceTarget(target);
    setProposeSourceOpen(true);
  };
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [milestonesOpen, setMilestonesOpen] = useState(false);
  const [issueTemplatesOpen, setIssueTemplatesOpen] = useState(false);
  const [playbooksOpen, setPlaybooksOpen] = useState(false);
  const [createFromTemplateOpen, setCreateFromTemplateOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [customFieldsOpen, setCustomFieldsOpen] = useState(false);
  const [automationsOpen, setAutomationsOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<ProjectTaskCard | null>(null);
  const [moveError, setMoveError] = useState<unknown>(null);
  const [bar, setBar] = useState<TaskFilterState>(EMPTY_TASK_FILTER);
  const [sort, setSort] = useState<SavedViewSort | null>(null);
  const [cycleFilter, setCycleFilter] = useState<ProjectCycleFilter>({ mode: 'all' });
  const [priorityFilters, setPriorityFilters] = useState<ProjectTaskPriority[]>([]);
  const [issueTypeFilters, setIssueTypeFilters] = useState<ProjectTaskIssueType[]>([]);
  const [labelFilters, setLabelFilters] = useState<string[]>([]);
  const [milestoneFilter, setMilestoneFilter] = useState('');
  const [customFieldFilters, setCustomFieldFilters] = useState<ProjectCustomFieldFilter[]>([]);
  const [sortByCustomFieldId, setSortByCustomFieldId] = useState('');
  const [sortDirection, setSortDirection] = useState<ProjectCustomFieldSortDirection>('asc');
  const [selectedMetricsCycleId, setSelectedMetricsCycleId] = useState('');
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);
  const [selectedSavedViewId, setSelectedSavedViewId] = useState<string | null>(null);
  const preSavedViewSnapshotRef = useRef<WorkViewFilterSnapshot<
    ProjectViewMode,
    {
      bar: TaskFilterState;
      sort: SavedViewSort | null;
      positionId: string;
      includeCancelled: boolean;
      timelinePositionId: string;
      timelineIncludeCancelled: boolean;
      priorityFilters: ProjectTaskPriority[];
      issueTypeFilters: ProjectTaskIssueType[];
      labelFilters: string[];
      milestoneFilter: string;
      cycleFilter: ProjectCycleFilter;
      customFieldFilters: ProjectCustomFieldFilter[];
      sortByCustomFieldId: string;
      sortDirection: ProjectCustomFieldSortDirection;
    }
  > | null>(null);
  const [savedViewClearKey, setSavedViewClearKey] = useState(0);
  const [kernelViewClearKey, setKernelViewClearKey] = useState(0);
  const lastSelectedTaskIdRef = useRef<string | null>(null);
  const filters: FilterAst = taskFilterToAst(bar);
  const searchTerm = useDebounced(bar.search.trim(), 300);
  const applied: FilterAst = taskFilterToAst({ ...bar, search: searchTerm });
  const toProjectSavedViewMode = (mode: ProjectViewMode): ProjectSavedViewMode =>
    mode === 'list' ||
    mode === 'table' ||
    mode === 'calendar' ||
    mode === 'timeline' ||
    mode === 'analytics'
      ? mode
      : 'board';
  const currentSavedViewSort: ProjectSavedViewSort | null =
    sort && (PROJECT_SORT_FIELDS as readonly string[]).includes(sort.field)
      ? { field: sort.field as ProjectSortField, dir: sort.dir }
      : null;
  const kernelTaskSort: SavedViewSort | null =
    sort && (sort.field === 'priority' || sort.field === 'story_points') ? null : sort;
  const effectiveSavedPositionId = view === 'timeline' ? timelinePositionId : positionId;
  const effectiveSavedIncludeCancelled = view === 'timeline' ? timelineIncludeCancelled : includeCancelled;
  const currentSavedViewFilters: ProjectSavedViewFilters = buildProjectSavedViewFilters({
    priorityFilters,
    issueTypeFilters,
    labelFilters,
    milestoneFilter,
    cycleFilter,
    customFieldFilters,
    positionId: effectiveSavedPositionId,
    includeCancelled: effectiveSavedIncludeCancelled,
    filters,
  });
  const applyKernelView = ({ filters: next, sort: nextSort }: ViewState) => {
    setBar(astToTaskFilter(next));
    setSort(nextSort);
    setSortByCustomFieldId('');
    setSortDirection('asc');
    preSavedViewSnapshotRef.current = null;
    setSelectedSavedViewId(null);
    setSavedViewClearKey((n) => n + 1);
  };
  const applySavedView = (next: ProjectSavedViewState) => {
    const nextPriorities = resolveSavedViewPriorities(next.filters);
    const nextIssueTypes = resolveSavedViewIssueTypes(next.filters);
    const nextLabelIds = next.filters.labelIds ?? [];
    const nextMilestoneId = next.filters.milestoneId ?? '';
    const nextCycleFilter = next.filters.cycleFilter ?? { mode: 'all' as const };
    const nextCustomFieldFilters = next.filters.customFields ?? [];
    const nextPositionId = next.filters.positionId ?? '';
    const nextIncludeCancelled = next.filters.includeCancelled ?? false;

    userPickedView.current = true;
    const restoredView: ProjectViewMode =
      next.viewMode === 'list' ||
      next.viewMode === 'table' ||
      next.viewMode === 'calendar' ||
      next.viewMode === 'timeline' ||
      next.viewMode === 'analytics'
        ? next.viewMode
        : 'board';
    const commitSavedViewState = () => {
      setView(restoredView);
      if (
        restoredView === 'board' ||
        restoredView === 'list' ||
        restoredView === 'table' ||
        restoredView === 'calendar' ||
        restoredView === 'timeline'
      ) {
        setLastWorkView(restoredView);
      }
      setPriorityFilters(nextPriorities);
      setIssueTypeFilters(nextIssueTypes);
      setLabelFilters([...nextLabelIds]);
      setMilestoneFilter(nextMilestoneId);
      setCycleFilter(nextCycleFilter);
      setCustomFieldFilters([...nextCustomFieldFilters]);
      setPositionId(nextPositionId);
      setIncludeCancelled(nextIncludeCancelled);
      setTimelinePositionId(nextPositionId);
      setTimelineIncludeCancelled(nextIncludeCancelled);
      setBar(astToTaskFilter((next.filters.bar ?? { v: 1, all: [] }) as FilterAst));
      setSort(next.sort);
      setSortByCustomFieldId('');
      setSortDirection('asc');
      setSelectedTaskIds([]);
      setKernelViewClearKey((n) => n + 1);
      lastSelectedTaskIdRef.current = null;
    };
    if (restoredView !== view) {
      const activeInContainer =
        typeof document !== 'undefined' &&
        workViewContainerRef.current !== null &&
        document.activeElement !== null &&
        workViewContainerRef.current.contains(document.activeElement);
      runViewTransition(commitSavedViewState, {
        cardMorph: (view === 'board' || view === 'list') && (restoredView === 'board' || restoredView === 'list'),
        focusTarget: activeInContainer ? () => workViewContainerRef.current : undefined,
      });
    } else {
      commitSavedViewState();
    }
    if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function' && window.location?.href) {
      try {
        const url = new URL(window.location.href);
        if (restoredView === 'board') {
          url.searchParams.delete('view');
        } else {
          url.searchParams.set('view', restoredView);
        }
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      } catch {
        // Ignore invalid synthetic test URLs.
      }
    }
  };
  const boardQueueRef = useRef(createBoardMutationQueue());
  const activeContextRef = useRef({ slug, id });
  activeContextRef.current = { slug, id };

  useEffect(() => {
    setPositionId('');
    setIncludeCancelled(false);
    setTimelinePositionId('');
    setTimelineIncludeCancelled(false);
    setTimeFilters(EMPTY_PROJECT_TIME_FILTER);
    setBar(EMPTY_TASK_FILTER);
    setSort(null);
    setMoveError(null);
    setEditingTask(null);
    pendingOpenTaskIdRef.current = null;
    setPendingOpenTaskId(null);
    setLabelsOpen(false);
    setMilestonesOpen(false);
    setIssueTemplatesOpen(false);
    setCreateFromTemplateOpen(false);
    setCustomFieldsOpen(false);
    setAutomationsOpen(false);
    setGithubOpen(false);
    setFilterPopoverOpen(false);
    setCycleFilter({ mode: 'all' });
    setPriorityFilters([]);
    setIssueTypeFilters([]);
    setLabelFilters([]);
    setMilestoneFilter('');
    setCustomFieldFilters([]);
    setSortByCustomFieldId('');
    setSortDirection('asc');
    setSelectedMetricsCycleId('');
    setSelectedTaskIds([]);
    preSavedViewSnapshotRef.current = null;
    setSelectedSavedViewId(null);
    setSavedViewClearKey((n) => n + 1);
    setKernelViewClearKey((n) => n + 1);
    lastSelectedTaskIdRef.current = null;
    setProposeSourceOpen(false);
    setProposeSourceTarget(null);
  }, [slug, id]);

  useEffect(() => {
    if (selectedTaskIds.length === 0) return;
    const dialogOpen =
      attachOpen ||
      proposeSourceOpen ||
      saveTemplateOpen ||
      importOpen ||
      columnsOpen ||
      labelsOpen ||
      milestonesOpen ||
      issueTemplatesOpen ||
      playbooksOpen ||
      createFromTemplateOpen ||
      settingsOpen ||
      customFieldsOpen ||
      automationsOpen ||
      githubOpen ||
      shortcutsOpen ||
      editingTask !== null;
    if (dialogOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedTaskIds([]);
        lastSelectedTaskIdRef.current = null;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    selectedTaskIds.length,
    attachOpen,
    proposeSourceOpen,
    saveTemplateOpen,
    importOpen,
    columnsOpen,
    labelsOpen,
    milestonesOpen,
    issueTemplatesOpen,
    playbooksOpen,
    createFromTemplateOpen,
    settingsOpen,
    customFieldsOpen,
    automationsOpen,
    githubOpen,
    shortcutsOpen,
    editingTask,
  ]);

  useEffect(() => {
    const onResize = () => {
      if (!userPickedView.current) {
        setView(defaultProjectView(window.innerWidth));
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const effectiveIncludeCancelled = includeCancelled || statusFilterIncludesCancelled(applied);
  const boardInput = buildProjectBoardInput({
    projectId: id,
    positionId,
    includeCancelled,
    cycleFilter,
    priorityFilters,
    issueTypeFilters,
    labelFilters,
    milestoneFilter,
    customFieldFilters,
    filters: applied,
    sort,
    sortByCustomFieldId,
    sortDirection,
  });
  const boardQueryOptions = orpc.projects.board.queryOptions({ input: boardInput });
  const boardQuery = useQuery({
    ...boardQueryOptions,
    placeholderData: (previous) => boardPlaceholderForProject(previous, id),
    // Task checkout releases are not pushed over SSE yet; poll only while an agent holds a lease.
    refetchInterval: (query) => (query.state.data?.tasks.some((item) => item.checkedOut) ? 5_000 : false),
  });
  const timelineInput = buildProjectTimelineInput({
    projectId: id,
    positionId: timelinePositionId,
    includeCancelled: timelineIncludeCancelled,
  });
  const timelineQuery = useQuery({
    ...orpc.projects.timeline.queryOptions({ input: timelineInput }),
    enabled: view === 'timeline',
    refetchInterval: (query) =>
      view === 'timeline' && query.state.data?.tasks.some((item) => item.checkedOut) ? 5_000 : false,
  });
  const timeTasksQuery = useQuery({
    ...orpc.projects.board.queryOptions({ input: { projectId: id } }),
    enabled:
      view === 'time' ||
      view === 'portal' ||
      view === 'proofs' ||
      view === 'snags_warranty' ||
      view === 'punch_handover',
    retry: false,
  });
  const projectTriageBadgeQuery = useQuery(
    orpc.projects.triage.list.queryOptions({ input: { projectId: id, statuses: ['pending'], limit: 1 } }),
  );
  const projectTriagePendingCount = projectTriageBadgeQuery.data?.counts?.pending ?? 0;
  const savedViewsQuery = useQuery(orpc.projects.savedView.list.queryOptions({ input: { projectId: id } }));
  const projectSavedViews = savedViewsQuery.data?.views ?? [];
  const cyclesEnabled = boardQuery.data?.project.cyclesEnabled === true;
  const pointsEnabled = boardQuery.data?.project.pointsEnabled === true;
  useEffect(() => {
    if (boardQuery.data && !cyclesEnabled && cycleFilter.mode !== 'all') {
      setCycleFilter({ mode: 'all' });
    }
  }, [boardQuery.data, cyclesEnabled, cycleFilter.mode]);
  const cyclesQuery = useQuery({
    ...orpc.projects.listCycles.queryOptions({ input: { projectId: id } }),
    enabled: cyclesEnabled,
  });
  const validCycleFilter: ProjectCycleFilter =
    cycleFilter.mode === 'cycle' &&
    cyclesQuery.data &&
    !cyclesQuery.data.cycles.some((c) => c.id === cycleFilter.cycleId)
      ? { mode: 'all' }
      : cycleFilter;
  useEffect(() => {
    if (
      cycleFilter.mode === 'cycle' &&
      cyclesQuery.data &&
      !cyclesQuery.data.cycles.some((c) => c.id === cycleFilter.cycleId)
    ) {
      setCycleFilter({ mode: 'all' });
    }
  }, [cyclesQuery.data, cycleFilter]);
  const validMetricsCycleId =
    selectedMetricsCycleId && cyclesQuery.data
      ? cyclesQuery.data.cycles.some((c) => c.id === selectedMetricsCycleId)
        ? selectedMetricsCycleId
        : ''
      : selectedMetricsCycleId;
  useEffect(() => {
    if (
      selectedMetricsCycleId &&
      cyclesQuery.data &&
      !cyclesQuery.data.cycles.some((c) => c.id === selectedMetricsCycleId)
    ) {
      setSelectedMetricsCycleId('');
    }
  }, [cyclesQuery.data, selectedMetricsCycleId]);
  useEffect(() => {
    const boardLabels = boardQuery.data?.labels;
    if (labelFilters.length > 0 && boardLabels) {
      const validIds = new Set(boardLabels.map((l) => l.id));
      setLabelFilters((prev) => {
        const next = prev.filter((item) => validIds.has(item));
        return next.length === prev.length ? prev : next;
      });
    }
  }, [boardQuery.data?.labels, labelFilters]);
  useEffect(() => {
    const boardCustomFields = boardQuery.data?.customFields;
    if (boardCustomFields) {
      const validIds = new Set(boardCustomFields.map((cf) => cf.id));
      if (customFieldFilters.length > 0) {
        setCustomFieldFilters((prev) => {
          const next = prev.filter((item) => validIds.has(item.fieldId));
          return next.length === prev.length ? prev : next;
        });
      }
      if (sortByCustomFieldId && !validIds.has(sortByCustomFieldId)) {
        setSortByCustomFieldId('');
        setSortDirection('asc');
      }
    }
  }, [boardQuery.data?.customFields, customFieldFilters, sortByCustomFieldId]);
  const cycleMetricsQuery = useQuery({
    ...orpc.projects.cycleMetrics.queryOptions({
      input: {
        projectId: id,
        ...(validMetricsCycleId ? { cycleId: validMetricsCycleId } : {}),
      },
    }),
    enabled: cyclesEnabled,
  });
  const me = useQuery(orpc.me.get.queryOptions());
  const automationsPendingQuery = useQuery({
    ...orpc.projects.automations.proposalsList.queryOptions({
      input: { projectId: id, status: 'pending', limit: 50 },
    }),
    enabled: Boolean(boardQuery.data),
  });
  const pendingAutomationProposalsCount = automationsPendingQuery.data?.proposals?.length ?? 0;
  const commsChannelsBadgeQuery = useQuery({
    ...orpc.projects.comms.channels.list.queryOptions({
      input: { projectId: id },
    }),
    enabled: Boolean(boardQuery.data),
  });
  const commsUnreadCount = commsChannelsBadgeQuery.data?.unreadTotal ?? 0;

  const resolveViewFocusTarget = () => {
    if (typeof document === 'undefined' || !workViewContainerRef.current || !document.activeElement) {
      return undefined;
    }
    return workViewContainerRef.current.contains(document.activeElement)
      ? () => workViewContainerRef.current
      : undefined;
  };

  const enqueueBoardMutation = (
    optimisticUpdate: (items: readonly ProjectTaskCard[]) => ProjectTaskCard[],
    mutationFn: (orgClient: BoardOrderClient, markCommitted: () => void) => Promise<void>,
  ) => {
    const queryKey = boardQueryOptions.queryKey;
    const originOrg = captureCurrentOrg();
    const capturedSlug = activeContextRef.current.slug;
    const capturedProjectId = id;
    const activeCardIdForFocus =
      activeTaskId !== null &&
      typeof document !== 'undefined' &&
      workViewContainerRef.current !== null &&
      workViewContainerRef.current.contains(document.activeElement)
        ? activeTaskId
        : null;
    runViewTransition(
      () => {
        if (
          !isSameOrgContext(originOrg) ||
          activeContextRef.current.slug !== capturedSlug ||
          activeContextRef.current.id !== capturedProjectId
        ) {
          return;
        }
        void boardQueueRef.current.enqueue({
          slug: capturedSlug,
          projectId: capturedProjectId,
          queryKey,
          keyHash: hashKey(queryKey),
          clientForOrg: boardOrderClientForOrg,
          getBoard: (key) =>
            isSameOrgContext(originOrg) && activeContextRef.current.slug === capturedSlug
              ? activeQueryClient.getQueryData<ProjectBoard>(key)
              : undefined,
          setBoard: (key, boardData) => {
            if (!isSameOrgContext(originOrg) || activeContextRef.current.slug !== capturedSlug) return;
            activeQueryClient.setQueryData<ProjectBoard>(key, (current) =>
              current && current.project?.id === capturedProjectId ? boardData : current,
            );
          },
          cancelQueries: (key) => {
            if (!isSameOrgContext(originOrg) || activeContextRef.current.slug !== capturedSlug) return;
            void activeQueryClient.cancelQueries({ queryKey: key });
          },
          refreshQueries: () => {
            if (!isSameOrgContext(originOrg) || activeContextRef.current.slug !== capturedSlug) return;
            invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, originOrg);
          },
          isActiveContext: (s, pid) =>
            isSameOrgContext(originOrg) &&
            activeContextRef.current.slug === s &&
            activeContextRef.current.id === pid,
          onStart: () => setMoveError(null),
          onError: setMoveError,
          optimisticUpdate,
          mutationFn,
        });
      },
      {
        cardMorph: view === 'board' || view === 'list',
        focusTarget:
          activeCardIdForFocus !== null && typeof document !== 'undefined'
            ? () => {
                if (
                  !isSameOrgContext(originOrg) ||
                  activeContextRef.current.slug !== capturedSlug ||
                  activeContextRef.current.id !== capturedProjectId
                ) {
                  return null;
                }
                const selector = `[data-task-id="${activeCardIdForFocus}"][data-kbd-active="true"]`;
                if (typeof document.querySelector === 'function') {
                  return document.querySelector<HTMLElement>(selector);
                }
                return document.body?.querySelector?.<HTMLElement>(selector) ?? null;
              }
            : undefined,
      },
    );
  };

  type CreateTaskMutateHolder = {
    value: OptimisticCreateTaskContext | undefined;
    serverTaskId?: string | undefined;
    cancelled: boolean;
    settled: boolean;
    originOrg: string | null;
    originSlug: string;
  };
  const baseCreateTask = orpc.projects.createTask.mutationOptions<CreateTaskMutateHolder>();
  const createTask = useMutation({
    ...baseCreateTask,
    onMutate: (vars) => {
      const originOrg = captureCurrentOrg();
      const originSlug = activeContextRef.current.slug;
      cancelProjectBoardQueries(activeQueryClient);
      beginProjectBoardWave(activeQueryClient, originOrg);
      const holder: CreateTaskMutateHolder = {
        value: undefined,
        cancelled: false,
        settled: false,
        originOrg,
        originSlug,
      };
      runViewTransition(
        () => {
          if (
            holder.cancelled ||
            holder.settled ||
            !isSameOrgContext(holder.originOrg) ||
            activeContextRef.current.slug !== holder.originSlug
          ) {
            return;
          }
          const created = applyOptimisticTaskCreate(activeQueryClient, {
            projectId: vars.projectId,
            title: vars.title,
            description: vars.description,
            assigneePositionId: vars.assigneePositionId,
            due: vars.due,
            checklist: vars.checklist,
            cycleId: vars.cycleId ?? undefined,
            status: vars.status,
            columnId: vars.columnId,
            priority: vars.priority,
            issueType: vars.issueType,
            milestoneId: vars.milestoneId,
            labelIds: vars.labelIds,
            beginWave: false,
            originOrg: holder.originOrg,
          });
          if (holder.serverTaskId && isSameOrgContext(holder.originOrg)) {
            reconcileOptimisticTaskCreate(activeQueryClient, created, holder.serverTaskId);
          }
          holder.value = created;
        },
        { cardMorph: view === 'board' || view === 'list' },
      );
      return holder;
    },
    onSuccess: (res, _vars, holder) => {
      if (
        !holder ||
        !isSameOrgContext(holder.originOrg) ||
        activeContextRef.current.slug !== holder.originSlug
      ) {
        finishOptimisticTaskCreate(activeQueryClient, holder?.value);
        return;
      }
      const nextTaskId = (res as { taskId?: string } | undefined)?.taskId;
      if (nextTaskId) holder.serverTaskId = nextTaskId;
      if (holder.value) {
        reconcileOptimisticTaskCreate(activeQueryClient, holder.value, nextTaskId);
      }
    },
    onError: (err, _vars, holder) => {
      if (holder) holder.cancelled = true;
      if (
        !holder ||
        !isSameOrgContext(holder.originOrg) ||
        activeContextRef.current.slug !== holder.originSlug
      ) {
        finishOptimisticTaskCreate(activeQueryClient, holder?.value);
        return;
      }
      rollbackOptimisticTaskCreate(activeQueryClient, holder.value);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, _vars, holder) => {
      if (holder) {
        holder.settled = true;
        finishOptimisticTaskCreate(activeQueryClient, holder.value);
        endProjectBoardWave(
          activeQueryClient,
          () => {
            if (
              isSameOrgContext(holder.originOrg) &&
              activeContextRef.current.slug === holder.originSlug
            ) {
              invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, holder.originOrg);
            }
          },
          holder.originOrg,
        );
      }
    },
  });

  type RemoveTaskMutateHolder = {
    value: OptimisticRemoveTaskContext | undefined;
    cancelled: boolean;
    settled: boolean;
    committed: boolean;
    originOrg: string | null;
    originSlug: string;
  };
  const baseRemoveTask = orpc.projects.removeTask.mutationOptions<RemoveTaskMutateHolder>();
  const removeTask = useMutation({
    ...baseRemoveTask,
    onMutate: (vars) => {
      const originOrg = captureCurrentOrg();
      const originSlug = activeContextRef.current.slug;
      cancelProjectBoardQueries(activeQueryClient);
      beginProjectBoardWave(activeQueryClient, originOrg);
      const holder: RemoveTaskMutateHolder = {
        value: undefined,
        cancelled: false,
        settled: false,
        committed: false,
        originOrg,
        originSlug,
      };
      runViewTransition(
        () => {
          if (
            holder.cancelled ||
            holder.settled ||
            !isSameOrgContext(holder.originOrg) ||
            activeContextRef.current.slug !== holder.originSlug
          ) {
            return;
          }
          holder.value = applyOptimisticTaskRemove(activeQueryClient, {
            projectId: vars.projectId,
            taskId: vars.taskId,
            beginWave: false,
            originOrg: holder.originOrg,
          });
        },
        { cardMorph: view === 'board' || view === 'list' },
      );
      return holder;
    },
    onSuccess: (_data, vars, holder) => {
      if (holder) holder.committed = true;
      finishOptimisticTaskRemove(activeQueryClient, holder?.value, {
        committed: true,
        projectId: vars.projectId,
        taskId: vars.taskId,
        originOrg: holder?.originOrg,
      });
    },
    onError: (err, _vars, holder) => {
      if (holder) holder.cancelled = true;
      if (
        !holder ||
        !isSameOrgContext(holder.originOrg) ||
        activeContextRef.current.slug !== holder.originSlug
      ) {
        return;
      }
      rollbackOptimisticTaskRemove(activeQueryClient, holder.value);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars, holder) => {
      if (holder) {
        holder.settled = true;
        finishOptimisticTaskRemove(activeQueryClient, holder.value, {
          committed: holder.committed,
          projectId: vars.projectId,
          taskId: vars.taskId,
          originOrg: holder.originOrg,
        });
        endProjectBoardWave(
          activeQueryClient,
          () => {
            if (
              isSameOrgContext(holder.originOrg) &&
              activeContextRef.current.slug === holder.originSlug
            ) {
              invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, holder.originOrg);
            }
          },
          holder.originOrg,
        );
      }
    },
  });

  type FieldMutationContext = {
    fieldCtx: OptimisticFieldContext;
    originOrg: string | null;
    originEpoch: number;
    originSlug: string;
  };

  const setTaskGroupMetadata = useMutation(orpc.projects.task.setMetadata.mutationOptions());
  const updateTaskGroupAssignee = useMutation(orpc.tasks.update.mutationOptions());
  const bulkUpdateTaskGroup = useMutation(orpc.projects.task.bulkUpdate.mutationOptions());

  const handleUpdateTaskGroupFields = (taskId: string, patch: TaskGroupSeedPatch) => {
    if (isOptimisticTaskPending(activeQueryClient, taskId)) return;
    const hasMetaPatch =
      patch.priority !== undefined ||
      patch.milestoneId !== undefined ||
      patch.issueType !== undefined;
    const hasAssigneePatch = patch.assigneePositionId !== undefined;
    if (!hasMetaPatch && !hasAssigneePatch) return;

    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(activeQueryClient);
    const originSlug = activeContextRef.current.slug;
    const capturedProjectId = id;
    const guard = { originOrg, originEpoch };
    const isSameContext = () =>
      isSameProjectOrgEpoch(activeQueryClient, guard) && activeContextRef.current.slug === originSlug;

    setMoveError(null);
    const bulkCtx = applyOptimisticBulkTaskUpdate(activeQueryClient, {
      projectId: capturedProjectId,
      taskIds: [taskId],
      priority: patch.priority,
      milestoneId: patch.milestoneId,
      milestonesCatalog: boardQuery.data?.milestones,
      issueType: patch.issueType,
      assigneePositionId: patch.assigneePositionId,
      originOrg,
      originEpoch,
    });

    void serializeTaskMutation(activeQueryClient, taskId, async () => {
      try {
        if (!isSameContext()) return;
        if (hasMetaPatch && hasAssigneePatch) {
          await bulkUpdateTaskGroup.mutateAsync({
            projectId: capturedProjectId,
            taskIds: [taskId],
            ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
            ...(patch.milestoneId !== undefined ? { milestoneId: patch.milestoneId } : {}),
            ...(patch.issueType !== undefined ? { issueType: patch.issueType } : {}),
            assigneePositionId: patch.assigneePositionId ?? null,
            idempotencyKey: crypto.randomUUID(),
          });
        } else if (hasMetaPatch) {
          await setTaskGroupMetadata.mutateAsync({
            projectId: capturedProjectId,
            taskId,
            ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
            ...(patch.milestoneId !== undefined ? { milestoneId: patch.milestoneId } : {}),
            ...(patch.issueType !== undefined ? { issueType: patch.issueType } : {}),
            idempotencyKey: crypto.randomUUID(),
          });
        } else if (hasAssigneePatch) {
          const fallbackRev = boardTasksRef.current?.find((item) => item.id === taskId)?.revision;
          const latestRev = readLatestTaskRevision(
            activeQueryClient,
            taskId,
            fallbackRev,
            capturedProjectId,
            originOrg,
          );
          const updated = (await updateTaskGroupAssignee.mutateAsync({
            id: taskId,
            assigneePositionId: patch.assigneePositionId ?? null,
            ...taskRevisionPrecondition(latestRev),
            idempotencyKey: crypto.randomUUID(),
          })) as { revision?: number | undefined } | undefined;
          if (typeof updated?.revision === 'number' && isSameContext()) {
            updateOptimisticTaskRevision(
              activeQueryClient,
              taskId,
              updated.revision,
              capturedProjectId,
              originOrg,
            );
          }
        }
        if (isSameContext()) {
          commitOptimisticBulkPatchBaseline(activeQueryClient, bulkCtx);
        }
      } catch (err) {
        if (isSameContext()) {
          rollbackOptimisticBulkPatch(activeQueryClient, bulkCtx);
          setMoveError(err);
          toast(errorMessage(err), 'error');
        }
      } finally {
        finishOptimisticBulkPatch(activeQueryClient, bulkCtx, () => {
          if (isSameContext()) {
            invalidateClientProjectQueries(
              activeQueryClient,
              refreshProjectQueries,
              originOrg,
              originEpoch,
            );
          }
        });
      }
    });
  };

  const [savingTimelineTaskId, setSavingTimelineTaskId] = useState<string | null>(null);
  type SetTaskDatesVars = {
    projectId: string;
    taskId: string;
    startOn?: string | null | undefined;
    due?: string | null | undefined;
    idempotencyKey: string;
  };
  const baseSetTaskDates = orpc.projects.setTaskDates.mutationOptions();
  const setTaskDates = useMutation<unknown, unknown, SetTaskDatesVars, FieldMutationContext>({
    ...(baseSetTaskDates.mutationKey ? { mutationKey: baseSetTaskDates.mutationKey } : {}),
    mutationFn: (vars) => {
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(activeQueryClient);
      const originSlug = activeContextRef.current.slug;
      return serializeTaskMutation(activeQueryClient, vars.taskId, async () => {
        if (
          !isSameProjectOrgEpoch(activeQueryClient, { originOrg, originEpoch }) ||
          activeContextRef.current.slug !== originSlug
        ) {
          return undefined;
        }
        if (typeof baseSetTaskDates.mutationFn === 'function') {
          return (baseSetTaskDates.mutationFn as unknown as (v: SetTaskDatesVars) => Promise<unknown>)(vars);
        }
        return orpc.projects.setTaskDates.call(vars);
      });
    },
    onMutate: (vars) => {
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(activeQueryClient);
      const originSlug = activeContextRef.current.slug;
      const fieldCtx = applyOptimisticTaskFieldPatch(activeQueryClient, {
        taskId: vars.taskId,
        projectId: vars.projectId,
        field: 'dates',
        patch: {
          ...(vars.startOn !== undefined ? { startOn: vars.startOn } : {}),
          ...(vars.due !== undefined ? { due: vars.due } : {}),
        },
        originOrg,
        originEpoch,
      });
      return { fieldCtx, originOrg, originEpoch, originSlug };
    },
    onSuccess: (_data, _vars, ctx) => {
      if (
        !ctx ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeContextRef.current.slug !== ctx.originSlug
      ) {
        return;
      }
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx.fieldCtx);
    },
    onError: (err, _vars, ctx) => {
      if (
        !ctx ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeContextRef.current.slug !== ctx.originSlug
      ) {
        return;
      }
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx.fieldCtx);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, _vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx?.fieldCtx, () => {
        if (
          ctx &&
          isSameProjectOrgEpoch(activeQueryClient, ctx) &&
          activeContextRef.current.slug === ctx.originSlug
        ) {
          invalidateClientProjectQueries(
            activeQueryClient,
            refreshProjectQueries,
            ctx.originOrg,
            ctx.originEpoch,
          );
        }
      });
    },
  });

  type SetTaskPointsVars = {
    projectId: string;
    taskId: string;
    storyPoints: number | null;
    idempotencyKey: string;
  };
  const baseSetTaskPoints = orpc.projects.setTaskPoints.mutationOptions();
  const setTaskPoints = useMutation<unknown, unknown, SetTaskPointsVars, FieldMutationContext>({
    ...(baseSetTaskPoints.mutationKey ? { mutationKey: baseSetTaskPoints.mutationKey } : {}),
    mutationFn: (vars) => {
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(activeQueryClient);
      const originSlug = activeContextRef.current.slug;
      return serializeTaskMutation(activeQueryClient, vars.taskId, async () => {
        if (
          !isSameProjectOrgEpoch(activeQueryClient, { originOrg, originEpoch }) ||
          activeContextRef.current.slug !== originSlug
        ) {
          return undefined;
        }
        if (typeof baseSetTaskPoints.mutationFn === 'function') {
          return (baseSetTaskPoints.mutationFn as unknown as (v: SetTaskPointsVars) => Promise<unknown>)(vars);
        }
        return orpc.projects.setTaskPoints.call(vars);
      });
    },
    onMutate: (vars) => {
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(activeQueryClient);
      const originSlug = activeContextRef.current.slug;
      const fieldCtx = applyOptimisticTaskFieldPatch(activeQueryClient, {
        taskId: vars.taskId,
        projectId: vars.projectId,
        field: 'storyPoints',
        patch: { storyPoints: vars.storyPoints },
        originOrg,
        originEpoch,
      });
      return { fieldCtx, originOrg, originEpoch, originSlug };
    },
    onSuccess: (_data, vars, ctx) => {
      if (
        !ctx ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeContextRef.current.slug !== ctx.originSlug
      ) {
        return;
      }
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx.fieldCtx, { storyPoints: vars.storyPoints });
    },
    onError: (err, _vars, ctx) => {
      if (
        !ctx ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeContextRef.current.slug !== ctx.originSlug
      ) {
        return;
      }
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx.fieldCtx);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, _vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx?.fieldCtx, () => {
        if (
          ctx &&
          isSameProjectOrgEpoch(activeQueryClient, ctx) &&
          activeContextRef.current.slug === ctx.originSlug
        ) {
          invalidateClientProjectQueries(
            activeQueryClient,
            refreshProjectQueries,
            ctx.originOrg,
            ctx.originEpoch,
          );
        }
      });
    },
  });

  type SetTaskCycleVars = {
    projectId: string;
    taskId: string;
    cycleId: string | null;
    idempotencyKey: string;
  };
  const baseSetTaskCycle = orpc.projects.setTaskCycle.mutationOptions();
  const setTaskCycle = useMutation<unknown, unknown, SetTaskCycleVars, FieldMutationContext>({
    ...(baseSetTaskCycle.mutationKey ? { mutationKey: baseSetTaskCycle.mutationKey } : {}),
    mutationFn: (vars) => {
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(activeQueryClient);
      const originSlug = activeContextRef.current.slug;
      return serializeTaskMutation(activeQueryClient, vars.taskId, async () => {
        if (
          !isSameProjectOrgEpoch(activeQueryClient, { originOrg, originEpoch }) ||
          activeContextRef.current.slug !== originSlug
        ) {
          return undefined;
        }
        if (typeof baseSetTaskCycle.mutationFn === 'function') {
          return (baseSetTaskCycle.mutationFn as unknown as (v: SetTaskCycleVars) => Promise<unknown>)(vars);
        }
        return orpc.projects.setTaskCycle.call(vars);
      });
    },
    onMutate: (vars) => {
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(activeQueryClient);
      const originSlug = activeContextRef.current.slug;
      const fieldCtx = applyOptimisticTaskFieldPatch(activeQueryClient, {
        taskId: vars.taskId,
        projectId: vars.projectId,
        field: 'cycleId',
        patch: { cycleId: vars.cycleId },
        originOrg,
        originEpoch,
      });
      return { fieldCtx, originOrg, originEpoch, originSlug };
    },
    onSuccess: (_data, vars, ctx) => {
      if (
        !ctx ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeContextRef.current.slug !== ctx.originSlug
      ) {
        return;
      }
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx.fieldCtx, { cycleId: vars.cycleId });
    },
    onError: (err, _vars, ctx) => {
      if (
        !ctx ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeContextRef.current.slug !== ctx.originSlug
      ) {
        return;
      }
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx.fieldCtx);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, _vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx?.fieldCtx, () => {
        if (
          ctx &&
          isSameProjectOrgEpoch(activeQueryClient, ctx) &&
          activeContextRef.current.slug === ctx.originSlug
        ) {
          invalidateClientProjectQueries(
            activeQueryClient,
            refreshProjectQueries,
            ctx.originOrg,
            ctx.originEpoch,
          );
        }
      });
    },
  });

  const handleViewChange = (next: ProjectViewMode, opts?: { animate?: boolean | undefined }) => {
    if (
      (next === 'subcontracts' || next === 'material-receipts') &&
      boardQuery.data &&
      !boardQuery.data.project.canManage
    ) {
      return;
    }
    const commitViewState = () => {
      userPickedView.current = true;
      setView(next);
      if (
        next === 'board' ||
        next === 'list' ||
        next === 'table' ||
        next === 'calendar' ||
        next === 'timeline'
      ) {
        setLastWorkView(next);
      }
      if (next !== 'board' && next !== 'list' && next !== 'table') {
        setSelectedTaskIds([]);
        lastSelectedTaskIdRef.current = null;
      }
      if (next !== 'calendar') {
        setCalendarVyPanelOpen(false);
      }
    };
    const currentView = viewRef.current;
    const isWorkMode = (m: ProjectViewMode) =>
      m === 'board' || m === 'list' || m === 'table' || m === 'calendar' || m === 'timeline';
    if (opts?.animate !== false && next !== currentView && (isWorkMode(currentView) || isWorkMode(next))) {
      runViewTransition(commitViewState, {
        cardMorph: (currentView === 'board' || currentView === 'list') && (next === 'board' || next === 'list'),
        focusTarget: resolveViewFocusTarget(),
      });
    } else {
      commitViewState();
    }
    if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function' && window.location?.href) {
      try {
        const url = new URL(window.location.href);
        if (next === 'board') {
          url.searchParams.delete('view');
        } else {
          url.searchParams.set('view', next);
        }
        if (next !== 'comms') {
          url.searchParams.delete('channelId');
          url.searchParams.delete('threadId');
          url.searchParams.delete('messageId');
        }
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      } catch {
        // Ignore invalid synthetic test URLs.
      }
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const pending = parseProjectViewParam(peekPendingProjectView(id));
    if (pending) {
      clearPendingProjectView(id);
      if (window.location?.href && typeof window.history?.replaceState === 'function') {
        try {
          const url = new URL(window.location.href);
          if (pending === 'board') {
            url.searchParams.delete('view');
          } else {
            url.searchParams.set('view', pending);
          }
          window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
        } catch {
          // Ignore invalid synthetic test URLs.
        }
      }
      notifyProjectViewSelect(id, pending);
    }
    const onSelect = (event: Event) => {
      const detail = (event as CustomEvent<ProjectViewSelectDetail>).detail;
      if (!detail || detail.projectId !== id) return;
      const parsed = parseProjectViewParam(detail.view);
      if (parsed) handleViewChange(parsed);
      if (detail.channelId !== undefined) setCommsChannelId(detail.channelId ?? null);
      if (detail.threadId !== undefined) setCommsThreadId(detail.threadId ?? null);
      if (detail.messageId !== undefined) {
        setCommsMessageId(detail.messageId ?? null);
        if (detail.messageId) {
          setCommsMessageFocusKey((k) => k + 1);
        }
      } else if (parsed === 'comms') {
        setCommsMessageId(null);
      }
    };
    const onPopState = () => {
      if (!window.location) return;
      const params = new URLSearchParams(window.location.search);
      const parsed = parseProjectViewParam(params.get('view'));
      handleViewChange(parsed ?? lastWorkViewRef.current);
      setCommsChannelId(params.get('channelId'));
      setCommsThreadId(params.get('threadId'));
      const nextMessageId = params.get('messageId');
      setCommsMessageId(nextMessageId);
      if (nextMessageId) {
        setCommsMessageFocusKey((k) => k + 1);
      }
      setDetailTriageNotifyPending(params.get('notify') === 'pending');
    };
    window.addEventListener(PROJECT_VIEW_SELECT_EVENT, onSelect);
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener(PROJECT_VIEW_SELECT_EVENT, onSelect);
      window.removeEventListener('popstate', onPopState);
    };
  }, [id]);

  useEffect(() => {
    if (!boardQuery.data || boardQuery.isPlaceholderData) return;
    boardTasksRef.current = boardQuery.data.tasks;
    const visibleIds = new Set(boardQuery.data.tasks.map((task) => task.id));
    setSelectedTaskIds((prev) => {
      const next = prev.filter((taskId) => visibleIds.has(taskId));
      return next.length === prev.length ? prev : next;
    });
    if (pendingOpenTaskId) {
      const target =
        boardQuery.data.tasks.find((task) => task.id === pendingOpenTaskId) ??
        timeTasksQuery.data?.tasks.find((task) => task.id === pendingOpenTaskId);
      if (target) {
        pendingOpenTaskIdRef.current = null;
        setEditingTaskInitialSection(undefined);
        setEditingTask(target);
        setPendingOpenTaskId(null);
      }
    }
  }, [boardQuery.data, boardQuery.isPlaceholderData, pendingOpenTaskId, timeTasksQuery.data]);

  const handleOpenProjectTaskById = (taskId: string, opts?: { fallbackNavigate?: boolean }) => {
    const found =
      boardTasksRef.current?.find((item) => item.id === taskId) ??
      boardQuery.data?.tasks.find((item) => item.id === taskId) ??
      timeTasksQuery.data?.tasks.find((item) => item.id === taskId);
    if (found) {
      pendingOpenTaskIdRef.current = null;
      setPendingOpenTaskId((current) => (current === taskId ? null : current));
      setEditingTaskInitialSection(undefined);
      setEditingTask(found);
      return;
    }

    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(activeQueryClient);
    const originSlug = activeContextRef.current.slug;
    const capturedProjectId = activeContextRef.current.id;
    const isStillCurrent = () =>
      pendingOpenTaskIdRef.current === taskId &&
      isSameProjectOrgEpoch(activeQueryClient, { originOrg, originEpoch }) &&
      activeContextRef.current.slug === originSlug &&
      activeContextRef.current.id === capturedProjectId;

    pendingOpenTaskIdRef.current = taskId;
    setPendingOpenTaskId(taskId);

    void (async () => {
      let lastError: unknown = null;
      try {
        // When active board filters hide the task (e.g. a newly created Client Portal revision task),
        // refetch the unfiltered project board first (#8722 req #6).
        const refreshed = boardFiltered ? await timeTasksQuery.refetch() : await boardQuery.refetch();
        if (!isStillCurrent()) return;
        if (refreshed.error) {
          lastError = refreshed.error;
        }
        const loaded = refreshed.data?.tasks.find((item) => item.id === taskId);
        if (loaded) {
          pendingOpenTaskIdRef.current = null;
          setPendingOpenTaskId((current) => (current === taskId ? null : current));
          setEditingTaskInitialSection(undefined);
          setEditingTask(loaded);
          return;
        }
      } catch (err) {
        lastError = err;
      }

      if (!isStillCurrent()) return;

      // Fall back to direct single-task fetch when the board is truncated or the task is excluded (e.g. cancelled).
      try {
        const orgClient = clientForOrg(originSlug) as {
          tasks?: { get?: (input: { id: string }) => Promise<Awaited<ReturnType<typeof orpc.tasks.get.call>>> };
        };
        const detail =
          typeof orgClient?.tasks?.get === 'function'
            ? await orgClient.tasks.get({ id: taskId })
            : await orpc.tasks.get.call({ id: taskId });
        if (!isStillCurrent()) return;
        if (detail?.task) {
          pendingOpenTaskIdRef.current = null;
          setPendingOpenTaskId((current) => (current === taskId ? null : current));
          setEditingTaskInitialSection(undefined);
          setEditingTask(taskDetailToProjectTaskCard(detail));
          return;
        }
      } catch (err) {
        lastError = err;
      }

      if (!isStillCurrent()) return;
      pendingOpenTaskIdRef.current = null;
      setPendingOpenTaskId((current) => (current === taskId ? null : current));
      if (opts?.fallbackNavigate) {
        void navigate({ to: '/$slug/tasks/$id', params: { slug: originSlug, id: taskId } });
      } else if (lastError !== null) {
        toast(errorMessage(lastError), 'error');
      }
    })();
  };

  const handleOpenProjectTaskByIdRef = useRef(handleOpenProjectTaskById);
  handleOpenProjectTaskByIdRef.current = handleOpenProjectTaskById;

  useEffect(() => {
    if (!boardQuery.data || boardQuery.isPlaceholderData) return;
    if (
      (view === 'subcontracts' || view === 'material-receipts') &&
      !boardQuery.data.project.canManage
    ) {
      const fallback = lastWorkViewRef.current || 'board';
      setView(fallback);
      if (
        typeof window !== 'undefined' &&
        typeof window.history?.replaceState === 'function' &&
        window.location?.href
      ) {
        try {
          const url = new URL(window.location.href);
          if (fallback === 'board') {
            url.searchParams.delete('view');
          } else {
            url.searchParams.set('view', fallback);
          }
          window.history.replaceState(
            window.history.state,
            '',
            `${url.pathname}${url.search}${url.hash}`,
          );
        } catch {
          // Ignore invalid synthetic test URLs.
        }
      }
    }
  }, [boardQuery.data, boardQuery.isPlaceholderData, view]);

  useEffect(() => {
    if (!boardQuery.data || boardQuery.isPlaceholderData) return;
    const urlTaskId = initialUrlTaskIdRef.current;
    if (!urlTaskId || initialUrlTaskHandledRef.current === urlTaskId) return;
    initialUrlTaskHandledRef.current = urlTaskId;
    handleOpenProjectTaskByIdRef.current(urlTaskId);
  }, [boardQuery.data, boardQuery.isPlaceholderData]);

  const handleToggleTaskSelect = (
    taskId: string,
    opts: { shiftKey: boolean; orderedIds: readonly string[] },
  ) => {
    if (isOptimisticTaskPending(activeQueryClient, taskId)) return;
    setSelectedTaskIds((prev) => {
      const anchorId = lastSelectedTaskIdRef.current;
      if (opts.shiftKey && anchorId !== null) {
        const startIdx = opts.orderedIds.indexOf(anchorId);
        const endIdx = opts.orderedIds.indexOf(taskId);
        if (startIdx >= 0 && endIdx >= 0) {
          const [from, to] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
          const rangeIds = opts.orderedIds
            .slice(from, to + 1)
            .filter((idItem) => !isOptimisticTaskPending(activeQueryClient, idItem));
          const nextSet = new Set(prev);
          for (const idItem of rangeIds) nextSet.add(idItem);
          lastSelectedTaskIdRef.current = taskId;
          return [...nextSet];
        }
      }
      lastSelectedTaskIdRef.current = taskId;
      return prev.includes(taskId) ? prev.filter((item) => item !== taskId) : [...prev, taskId];
    });
  };

  const isWorkItemsViewForShortcuts =
    view === 'board' ||
    view === 'list' ||
    view === 'table' ||
    view === 'calendar' ||
    view === 'timeline';
  useProjectBoardShortcuts({
    enabled: Boolean(boardQuery.data) && isWorkItemsViewForShortcuts,
    shortcutsDialogOpen: shortcutsOpen,
    onAction: (action) => {
      const currentBoard = boardQuery.data;
      if (!currentBoard) return false;
      const canWriteProject = currentBoard.project.canWrite && currentBoard.project.status !== 'archived';
      const isBoardOrList = view === 'board' || view === 'list' || view === 'table';
      const hasInlineSearch = isBoardOrList || view === 'calendar';
      const visibleActiveId =
        isBoardOrList && activeTaskId && visibleTaskIdsRef.current.includes(activeTaskId)
          ? activeTaskId
          : null;
      switch (action) {
        case 'new_task':
          if (!canWriteProject) return false;
          setQuickAddOpen(true);
          return true;
        case 'focus_search':
          if (!hasInlineSearch) return false;
          inlineSearchRef.current?.focus();
          return true;
        case 'next_task':
          if (!isBoardOrList || visibleTaskIdsRef.current.length === 0) return false;
          setActiveTaskId((cur) => stepActiveTaskIndex(visibleTaskIdsRef.current, cur, 'next'));
          return true;
        case 'prev_task':
          if (!isBoardOrList || visibleTaskIdsRef.current.length === 0) return false;
          setActiveTaskId((cur) => stepActiveTaskIndex(visibleTaskIdsRef.current, cur, 'prev'));
          return true;
        case 'edit_task': {
          if (!canWriteProject || !visibleActiveId || isOptimisticTaskPending(activeQueryClient, visibleActiveId)) {
            return false;
          }
          const target = currentBoard.tasks.find((item) => item.id === visibleActiveId);
          if (!target) return false;
          setEditingTaskInitialSection(undefined);
          setEditingTask(target);
          return true;
        }
        case 'assign_task':
        case 'set_priority':
        case 'set_status': {
          if (
            !canWriteProject ||
            !isBoardOrList ||
            view === 'table' ||
            !visibleActiveId ||
            isOptimisticTaskPending(activeQueryClient, visibleActiveId) ||
            typeof document === 'undefined'
          ) {
            return false;
          }
          const editorKind =
            action === 'assign_task' ? 'assignee' : action === 'set_priority' ? 'priority' : 'status';
          const activeCard = Array.from(
            document.querySelectorAll<HTMLElement>('[data-kbd-active="true"][data-task-id]'),
          ).find((el) => el.getAttribute('data-task-id') === visibleActiveId);
          const trigger = activeCard?.querySelector<HTMLButtonElement>(
            `button[data-inline-editor="${editorKind}"]:not([disabled])`,
          );
          if (!trigger) return false;
          trigger.scrollIntoView?.({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
          trigger.focus();
          trigger.click();
          return true;
        }
        case 'toggle_select':
          if (!canWriteProject || !visibleActiveId || isOptimisticTaskPending(activeQueryClient, visibleActiveId)) {
            return false;
          }
          handleToggleTaskSelect(visibleActiveId, {
            shiftKey: false,
            orderedIds: visibleTaskIdsRef.current,
          });
          return true;
        case 'toggle_filter':
          setFilterPopoverOpen((prev) => !prev);
          return true;
        case 'toggle_display':
          setDisplayPopoverOpen((prev) => !prev);
          return true;
        case 'view_board':
          handleViewChange('board');
          return true;
        case 'view_list':
          handleViewChange('list');
          return true;
        case 'view_table':
          handleViewChange('table');
          return true;
        case 'move_col_prev':
          if (
            !canWriteProject ||
            !visibleActiveId ||
            view === 'table' ||
            isOptimisticTaskPending(activeQueryClient, visibleActiveId)
          ) {
            return false;
          }
          columnMoveSeqRef.current += 1;
          setColumnMoveRequest({ taskId: visibleActiveId, delta: -1, seq: columnMoveSeqRef.current });
          return true;
        case 'move_col_next':
          if (
            !canWriteProject ||
            !visibleActiveId ||
            view === 'table' ||
            isOptimisticTaskPending(activeQueryClient, visibleActiveId)
          ) {
            return false;
          }
          columnMoveSeqRef.current += 1;
          setColumnMoveRequest({ taskId: visibleActiveId, delta: 1, seq: columnMoveSeqRef.current });
          return true;
        case 'open_vy': {
          if (!canWriteProject || !visibleActiveId || isOptimisticTaskPending(activeQueryClient, visibleActiveId)) {
            return false;
          }
          const target = currentBoard.tasks.find((item) => item.id === visibleActiveId);
          if (!target) return false;
          setEditingTaskInitialSection('vy');
          setEditingTask(target);
          return true;
        }
        case 'toggle_shortcuts':
          setShortcutsOpen((prev) => !prev);
          return true;
      }
    },
  });

  if (!boardQuery.data) {
    if (boardQuery.error) return <LoadError error={boardQuery.error} refetch={boardQuery.refetch} isFetching={boardQuery.isFetching} />;
    return <PageSkeleton />;
  }

  const board = boardQuery.data;
  const { project, seats, members, tasks, hiddenByEntityCount } = board;
  const currentUserId = me.data?.userId ?? null;
  const currentOrgRole = members.find((m) => m.userId === currentUserId)?.role;
  const canUseSiteLogAdvisor =
    project.canManage ||
    project.canWrite ||
    currentOrgRole === 'owner' ||
    currentOrgRole === 'admin' ||
    currentOrgRole === 'member';
  const canConfigureGithub = (currentOrgRole === 'owner' || currentOrgRole === 'admin') && project.status !== 'archived';
  const githubEnabled = project.githubEnabled === true;
  const otherMemberCount = countOtherProjectMembers(members, currentUserId);
  const projectMemberCount = members.filter((m) => m.onProject).length;
  const openCount = tasks.filter((item) => item.status !== 'done' && item.status !== 'cancelled').length;
  const completedTasks = tasks
    .filter((item) => item.status === 'done' && !isOptimisticTaskPending(activeQueryClient, item.id))
    .map((item) => ({
      id: item.id,
      title: item.title,
      tainted: item.tainted,
      milestoneId: item.milestoneId ?? null,
    }));
  const doneCount = completedTasks.length;
  const boardFiltered =
    Boolean(positionId) ||
    applied.all.length > 0 ||
    validCycleFilter.mode !== 'all' ||
    priorityFilters.length > 0 ||
    issueTypeFilters.length > 0 ||
    labelFilters.length > 0 ||
    Boolean(milestoneFilter) ||
    customFieldFilters.length > 0;
  const pct = projectCompletionPct(openCount, doneCount);
  const showSeatHint = hasUnseatedTeamMembers(board);

  const resolveCreateAutoCycleId = () => {
    if (!cyclesEnabled) return undefined;
    const selectedFilterCycle =
      validCycleFilter.mode === 'cycle'
        ? (cyclesQuery.data?.cycles ?? []).find((c) => c.id === validCycleFilter.cycleId)
        : undefined;
    if (validCycleFilter.mode === 'cycle' && selectedFilterCycle && selectedFilterCycle.status !== 'completed') {
      return selectedFilterCycle.id;
    }
    if (validCycleFilter.mode === 'active' && board.activeCycle) {
      return board.activeCycle.id;
    }
    return undefined;
  };

  const handleBoardCreateTask = (
    input: {
      title: string;
      description?: string;
      assigneePositionId: string | null;
      due?: string;
      checklist?: TaskChecklistStep[];
      status?: BoardColumnStatus;
      columnId?: string;
      priority?: ProjectTaskPriority;
      issueType?: ProjectTaskIssueType;
      milestoneId?: string | null;
      labelIds?: string[];
      templateId?: string;
      customFields?: ProjectBulkCustomFieldUpdateItem[];
    },
    done: () => void,
  ) => {
    const autoCycleId = resolveCreateAutoCycleId();
    const originOrg = captureCurrentOrg();
    const originSlug = activeContextRef.current.slug;
    createTask.mutate(
      {
        projectId: project.id,
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        assigneePositionId: input.assigneePositionId,
        ...(input.due ? { due: input.due } : {}),
        ...(input.checklist?.length ? { checklist: input.checklist } : {}),
        ...(autoCycleId ? { cycleId: autoCycleId } : {}),
        status: input.status ?? 'todo',
        ...(input.columnId ? { columnId: input.columnId } : {}),
        ...(input.priority ? { priority: input.priority } : {}),
        ...(input.issueType ? { issueType: input.issueType } : {}),
        ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
        ...(input.labelIds !== undefined ? { labelIds: input.labelIds } : {}),
        ...(input.templateId ? { templateId: input.templateId } : {}),
        ...(input.customFields && input.customFields.length > 0 ? { customFields: input.customFields } : {}),
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          if (!isSameOrgContext(originOrg) || activeContextRef.current.slug !== originSlug) return;
          done();
        },
      },
    );
  };

  const effectiveView: ProjectViewMode =
    (view === 'subcontracts' || view === 'material-receipts') && !project.canManage
      ? lastWorkView
      : view;

  const isWorkItemsView =
    effectiveView === 'board' ||
    effectiveView === 'list' ||
    effectiveView === 'table' ||
    effectiveView === 'calendar' ||
    effectiveView === 'timeline';
  const totalTaskCount = openCount + doneCount;
  const showNotesTab = notesInstalled();
  const canOpenAcceptance =
    project.visibility !== 'private' &&
    project.canWrite &&
    project.status !== 'archived' &&
    signAppEnabled;

  const activeSectionLabel =
    effectiveView === 'comms'
      ? t('detail.viewComms')
      : effectiveView === 'triage'
        ? t('detail.viewTriage')
        : effectiveView === 'time'
          ? t('detail.viewTime')
          : effectiveView === 'analytics'
            ? t('detail.viewAnalytics')
            : effectiveView === 'portal'
              ? t('detail.viewPortal')
              : effectiveView === 'proofs'
                ? t('detail.viewProofs')
                : effectiveView === 'site_logs'
                  ? t('detail.viewSiteLogs')
                  : effectiveView === 'snags_warranty'
                    ? t('detail.viewSnagsWarranty')
                    : effectiveView === 'punch_handover'
                      ? t('detail.viewPunchHandover')
                      : effectiveView === 'equipment'
                        ? t('detail.viewEquipment')
                        : effectiveView === 'drawings'
                          ? t('detail.viewDrawings')
                          : effectiveView === 'subcontracts'
                      ? t('detail.viewSubcontracts')
                      : effectiveView === 'material-receipts'
                        ? t('detail.viewMaterialReceipts')
                        : effectiveView === 'notes'
                        ? t('detail.viewNotes')
                        : effectiveView === 'automations'
                          ? t('detail.viewAutomations')
                          : t('detail.workItemsTab');

  const filterPositions = seats.map((seat) => ({
    id: seat.id,
    label: seatOptionLabel(seat, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix')),
  }));

  const extraSortOptions = [
    { value: 'priority:desc', label: t('softwareMeta.sort.priorityDesc') },
    { value: 'priority:asc', label: t('softwareMeta.sort.priorityAsc') },
    { value: 'story_points:desc', label: t('softwareMeta.sort.storyPointsDesc') },
    { value: 'story_points:asc', label: t('softwareMeta.sort.storyPointsAsc') },
  ];

  const displaySortOptions = [
    { value: '', label: tt('sort.default') },
    ...TASK_SORT_OPTIONS.map((value) => {
      const labelKey =
        value === 'due:asc'
          ? 'sort.due_asc'
          : value === 'due:desc'
            ? 'sort.due_desc'
            : value === 'created:asc'
              ? 'sort.created_asc'
              : value === 'created:desc'
                ? 'sort.created_desc'
                : value === 'updated:asc'
                  ? 'sort.updated_asc'
                  : value === 'updated:desc'
                    ? 'sort.updated_desc'
                    : value === 'title:asc'
                      ? 'sort.title_asc'
                      : 'sort.title_desc';
      return { value, label: tt(labelKey) };
    }),
    ...extraSortOptions,
  ];

  const clearAllProjectFilters = () => {
    if (view === 'timeline') {
      setTimelinePositionId('');
      setTimelineIncludeCancelled(false);
      preSavedViewSnapshotRef.current = null;
      setSelectedSavedViewId(null);
      setSavedViewClearKey((n) => n + 1);
      return;
    }
    setBar(EMPTY_TASK_FILTER);
    setSort(null);
    setPositionId('');
    setIncludeCancelled(false);
    setPriorityFilters([]);
    setIssueTypeFilters([]);
    setLabelFilters([]);
    setMilestoneFilter('');
    setCustomFieldFilters([]);
    setSortByCustomFieldId('');
    setSortDirection('asc');
    preSavedViewSnapshotRef.current = null;
    setSelectedSavedViewId(null);
    setSavedViewClearKey((n) => n + 1);
    setKernelViewClearKey((n) => n + 1);
  };

  const activeFilterChips: ActiveProjectFilterChip[] = [];
  if (view === 'timeline') {
    if (timelinePositionId) {
      const seatLabel =
        timelinePositionId === 'root'
          ? t('detail.rootPosition')
          : (filterPositions.find((p) => p.id === timelinePositionId)?.label ?? timelinePositionId);
      activeFilterChips.push({
        key: 'position',
        label: `${t('detail.positionFilter')}: ${seatLabel}`,
        onDismiss: () => setTimelinePositionId(''),
      });
    }
    if (timelineIncludeCancelled) {
      activeFilterChips.push({
        key: 'include-cancelled',
        label: t('detail.includeCancelled'),
        onDismiss: () => setTimelineIncludeCancelled(false),
      });
    }
  } else if (view === 'board' || view === 'list' || view === 'table' || view === 'calendar') {
    const trimmedSearch = bar.search.trim();
    if (trimmedSearch) {
      activeFilterChips.push({
        key: 'search',
        label: `${tt('filters.search')}: ${trimmedSearch}`,
        onDismiss: () => setBar({ ...bar, search: '' }),
      });
    }
    if (bar.status) {
      activeFilterChips.push({
        key: 'status',
        label: `${tt('filters.status')}: ${tt(`status.${bar.status}`)}`,
        onDismiss: () => setBar({ ...bar, status: '' }),
      });
    }
    if (bar.assignee) {
      const assigneeLabel =
        bar.assignee === 'me'
          ? tt('filters.assigneeMe')
          : bar.assignee === 'none'
            ? tt('filters.assigneeNone')
            : (filterPositions.find((p) => p.id === bar.assignee)?.label ?? tt('filters.removed'));
      activeFilterChips.push({
        key: 'assignee',
        label: `${tt('filters.assignee')}: ${assigneeLabel}`,
        onDismiss: () => setBar({ ...bar, assignee: '' }),
      });
    }
    if (bar.due) {
      const dueLabel =
        bar.due === 'overdue'
          ? tt('filters.dueOverdue')
          : bar.due === 'soon'
            ? tt('filters.dueSoon')
            : tt('filters.dueEmpty');
      activeFilterChips.push({
        key: 'due',
        label: `${tt('filters.due')}: ${dueLabel}`,
        onDismiss: () => setBar({ ...bar, due: '' }),
      });
    }
    if (bar.tainted) {
      activeFilterChips.push({
        key: 'tainted',
        label: `${tt('filters.tainted')}: ${bar.tainted === 'true' ? tt('filters.taintedAi') : tt('filters.taintedHuman')}`,
        onDismiss: () => setBar({ ...bar, tainted: '' }),
      });
    }
    for (let idx = 0; idx < bar.rest.length; idx += 1) {
      const cond = bar.rest[idx];
      if (!cond) continue;
      activeFilterChips.push({
        key: `rest-${idx}`,
        label: taskConditionLabel(cond, tt, filterPositions),
        onDismiss: () => setBar({ ...bar, rest: bar.rest.filter((_, j) => j !== idx) }),
      });
    }
    if (positionId) {
      const seatLabel =
        positionId === 'root'
          ? t('detail.rootPosition')
          : (filterPositions.find((p) => p.id === positionId)?.label ?? positionId);
      activeFilterChips.push({
        key: 'position',
        label: `${t('detail.positionFilter')}: ${seatLabel}`,
        onDismiss: () => setPositionId(''),
      });
    }
    if (includeCancelled) {
      activeFilterChips.push({
        key: 'include-cancelled',
        label: t('detail.includeCancelled'),
        onDismiss: () => setIncludeCancelled(false),
      });
    }
    for (const p of priorityFilters) {
      activeFilterChips.push({
        key: `priority-${p}`,
        label: `${t('softwareMeta.priorityLabel')}: ${t(`softwareMeta.priorities.${p}`)}`,
        onDismiss: () => setPriorityFilters((prev) => prev.filter((item) => item !== p)),
      });
    }
    for (const kind of issueTypeFilters) {
      activeFilterChips.push({
        key: `issue-type-${kind}`,
        label: `${t('softwareMeta.issueTypeLabel')}: ${t(`softwareMeta.issueTypes.${kind}`)}`,
        onDismiss: () => setIssueTypeFilters((prev) => prev.filter((item) => item !== kind)),
      });
    }
    for (const labelId of labelFilters) {
      const lbl = (board.labels ?? []).find((item) => item.id === labelId);
      activeFilterChips.push({
        key: `label-${labelId}`,
        label: lbl ? lbl.name : labelId,
        leading: lbl ? (
          <span className={`size-2 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[lbl.colorToken]}`} aria-hidden="true" />
        ) : undefined,
        onDismiss: () => setLabelFilters((prev) => prev.filter((item) => item !== labelId)),
      });
    }
    if (milestoneFilter) {
      const ms = (board.milestones ?? []).find((item) => item.id === milestoneFilter);
      activeFilterChips.push({
        key: 'milestone',
        label: `${t('softwareMeta.milestonesLabel')}: ${ms ? ms.name : milestoneFilter}`,
        onDismiss: () => setMilestoneFilter(''),
      });
    }
    for (const cfFilter of customFieldFilters) {
      const field = (board.customFields ?? []).find((f) => f.id === cfFilter.fieldId);
      const valText = Array.isArray(cfFilter.value)
        ? cfFilter.value.join(', ')
        : cfFilter.value !== undefined
          ? String(cfFilter.value)
          : '';
      activeFilterChips.push({
        key: `cf-${cfFilter.fieldId}-${cfFilter.op}`,
        label: valText ? `${field?.name ?? cfFilter.fieldId}: ${valText}` : (field?.name ?? cfFilter.fieldId),
        onDismiss: () =>
          setCustomFieldFilters((prev) =>
            prev.filter((item) => !(item.fieldId === cfFilter.fieldId && item.op === cfFilter.op)),
          ),
      });
    }
    if (sort) {
      const sortVal = taskSortValue(sort);
      const extraLabel = extraSortOptions.find((o) => o.value === sortVal)?.label;
      type TaskSortMessageKey =
        | 'sort.due_asc'
        | 'sort.due_desc'
        | 'sort.created_asc'
        | 'sort.created_desc'
        | 'sort.updated_asc'
        | 'sort.updated_desc'
        | 'sort.title_asc'
        | 'sort.title_desc';
      const sortKeyMap: Record<string, TaskSortMessageKey> = {
        'due:asc': 'sort.due_asc',
        'due:desc': 'sort.due_desc',
        'created:asc': 'sort.created_asc',
        'created:desc': 'sort.created_desc',
        'updated:asc': 'sort.updated_asc',
        'updated:desc': 'sort.updated_desc',
        'title:asc': 'sort.title_asc',
        'title:desc': 'sort.title_desc',
      };
      const sortKey = sortKeyMap[sortVal];
      const sortLabel = extraLabel ?? (sortKey ? tt(sortKey) : sortVal);
      activeFilterChips.push({
        key: 'sort',
        label: `${tt('filters.sort')}: ${sortLabel}`,
        onDismiss: () => setSort(null),
      });
    }
    if (sortByCustomFieldId) {
      const sortField = (board.customFields ?? []).find((f) => f.id === sortByCustomFieldId);
      const dirLabel = sortDirection === 'desc' ? t('customFields.sortDesc') : t('customFields.sortAsc');
      activeFilterChips.push({
        key: 'custom-field-sort',
        label: `${t('customFields.sortLabel')}: ${sortField?.name ?? sortByCustomFieldId} (${dirLabel})`,
        onDismiss: () => {
          setSortByCustomFieldId('');
          setSortDirection('asc');
        },
      });
    }
  }

  const activeCustomFields = (board.customFields ?? []).filter((f) => f.archivedAt === null);
  const activeRollups = (board.customFieldRollups ?? []).filter((r) => r.count > 0);
  const isMoreTabActive =
    effectiveView === 'triage' ||
    effectiveView === 'analytics' ||
    effectiveView === 'portal' ||
    effectiveView === 'proofs' ||
    effectiveView === 'site_logs' ||
    effectiveView === 'snags_warranty' ||
    effectiveView === 'punch_handover' ||
    effectiveView === 'equipment' ||
    effectiveView === 'drawings' ||
    (effectiveView === 'subcontracts' && project.canManage) ||
    (effectiveView === 'material-receipts' && project.canManage) ||
    effectiveView === 'automations';
  const moreTabBadgeCount =
    projectTriagePendingCount + (automationsTabEnabled ? pendingAutomationProposalsCount : 0);
  const handleExportCsv = () => {
    const assigneeByPositionId = new Map(
      seats.map((seat) => [
        seat.id,
        seatOptionLabel(seat, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix')),
      ]),
    );
    // board.tasks already populates task.customFields directly; pass undefined to avoid reallocating a map.
    const csv = buildProjectTasksCsv(tasks, activeCustomFields, undefined, {
      headers: {
        taskKey: t('customFields.csvHeaders.taskKey'),
        title: t('customFields.csvHeaders.title'),
        status: t('customFields.csvHeaders.status'),
        priority: t('customFields.csvHeaders.priority'),
        assignee: t('customFields.csvHeaders.assignee'),
        due: t('customFields.csvHeaders.due'),
      },
      statusLabels: {
        todo: tt('status.todo'),
        in_progress: tt('status.in_progress'),
        waiting: tt('status.waiting'),
        in_review: tt('status.in_review'),
        done: tt('status.done'),
        cancelled: tt('status.cancelled'),
      },
      priorityLabels: {
        none: t('softwareMeta.priorities.none'),
        low: t('softwareMeta.priorities.low'),
        medium: t('softwareMeta.priorities.medium'),
        high: t('softwareMeta.priorities.high'),
        urgent: t('softwareMeta.priorities.urgent'),
      },
      assigneeByPositionId,
      boolTrue: t('customFields.boolTrue'),
      boolFalse: t('customFields.boolFalse'),
    });
    downloadProjectTasksCsv(projectCsvFilename(project.name), csv);
  };
  const activeSavedView =
    selectedSavedViewId !== null
      ? (projectSavedViews.find((saved) => saved.id === selectedSavedViewId) ?? null)
      : null;
  const activeSavedViewId = activeSavedView ? activeSavedView.id : null;
  const toolbarActiveSavedViewId =
    activeSavedView && activeSavedView.viewMode === toProjectSavedViewMode(view)
      ? activeSavedView.id
      : null;

  return (
    <div className="flex min-w-0 flex-col">
      <header
        data-testid="project-detail-header"
        data-nav-mode={projectNavMode}
        className="z-20 flex flex-col border-b border-border bg-background/95 backdrop-blur-sm md:sticky md:top-0"
      >
        <div className="flex min-h-11.5 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-1 md:flex-nowrap md:px-4">
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Link
                    to="/$slug/projects"
                    params={{ slug }}
                    aria-label={t('backToList')}
                    className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7 md:min-h-0 md:min-w-0"
                  />
                }
              >
                <ProjectIcon name="back" className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>{t('backToList')}</TooltipContent>
            </Tooltip>
            <div className="flex min-w-0 items-center gap-1.5">
              <NavIcon name="projects" className="size-4 shrink-0 text-primary" />
              <Tooltip>
                <TooltipTrigger
                  render={<h1 className="max-w-44 truncate text-sm font-semibold text-foreground sm:max-w-56" />}
                >
                  {project.name}
                </TooltipTrigger>
                <TooltipContent>{project.name}</TooltipContent>
              </Tooltip>
              {project.status !== 'active' && (
                <Badge variant={projectStatusVariant(project.status)} className="h-5 px-1.5 text-xs">
                  {t(`status.${project.status}`)}
                </Badge>
              )}
              {project.visibility === 'private' && (
                <Badge variant="secondary" className="h-5 gap-1 px-1.5 text-xs" data-testid="project-detail-private-badge">
                  <VisibilityIcon shared={false} className="size-3" />
                  {t('visibility.privateBadge')}
                </Badge>
              )}
              {project.hrAlignment && (
                <ProjectHrOkrBadge
                  alignment={project.hrAlignment}
                  testId="project-detail-hr-okr-badge"
                  compact
                  className="hidden sm:inline-flex"
                />
              )}
            </div>
          </div>

          <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border md:inline-block" />

          {projectNavMode === 'tabbed' ? (
            <div className="order-3 flex w-full min-w-0 flex-nowrap items-center gap-0.5 overflow-x-auto md:order-2 md:w-auto md:flex-1">
              <div
                role="tablist"
                aria-label={t('detail.featureTabsLabel')}
                onKeyDown={(event) => {
                  const keys = ['ArrowRight', 'ArrowLeft', 'Home', 'End'];
                  if (!keys.includes(event.key)) return;
                  const tabs = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
                  );
                  if (tabs.length === 0) return;
                  const currentIndex = tabs.indexOf(document.activeElement as HTMLButtonElement);
                  if (currentIndex < 0) return;
                  event.preventDefault();
                  const nextIndex =
                    event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? tabs.length - 1
                        : event.key === 'ArrowRight'
                          ? (currentIndex + 1) % tabs.length
                          : (currentIndex - 1 + tabs.length) % tabs.length;
                  const nextTab = tabs[nextIndex];
                  nextTab?.focus();
                  nextTab?.click();
                }}
                className="flex flex-nowrap items-center gap-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isWorkItemsView}
                  tabIndex={isWorkItemsView || isMoreTabActive ? 0 : -1}
                  onClick={() => handleViewChange(lastWorkView)}
                  data-testid="project-tab-work-items"
                  className={cn(
                    'inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                    isWorkItemsView
                      ? 'bg-primary/15 text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                >
                  <span>{t('detail.workItemsTab')}</span>
                  <Badge
                    variant="secondary"
                    className="h-4.5 min-w-5 justify-center px-1.5 text-xs tabular-nums"
                    data-testid="project-work-items-count"
                  >
                    {String(totalTaskCount)}
                  </Badge>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'comms'}
                  tabIndex={view === 'comms' ? 0 : -1}
                  onClick={() => handleViewChange('comms')}
                  data-testid="view-toggle-comms"
                  className={cn(
                    'inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                    view === 'comms'
                      ? 'bg-primary/15 text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                >
                  <span>{t('detail.viewComms')}</span>
                  {commsUnreadCount > 0 && (
                    <Badge
                      variant="brand"
                      className="h-4.5 px-1.5 text-xs tabular-nums"
                      data-testid="project-comms-tab-badge"
                    >
                      {String(commsUnreadCount)}
                    </Badge>
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === 'time'}
                  tabIndex={view === 'time' ? 0 : -1}
                  onClick={() => handleViewChange('time')}
                  data-testid="view-toggle-time"
                  className={cn(
                    'inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                    view === 'time'
                      ? 'bg-primary/15 text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                >
                  <span>{t('detail.viewTime')}</span>
                </button>
                {showNotesTab && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={view === 'notes'}
                    tabIndex={view === 'notes' ? 0 : -1}
                    onClick={() => handleViewChange('notes')}
                    data-testid="view-toggle-notes"
                    className={cn(
                      'inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                      view === 'notes'
                        ? 'bg-primary/15 text-primary'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                    )}
                  >
                    <span>{t('detail.viewNotes')}</span>
                  </button>
                )}
              </div>

              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label={
                    isMoreTabActive
                      ? `${activeSectionLabel}, ${t('detail.moreTabsAria')}`
                      : moreTabBadgeCount > 0
                        ? `${t('detail.moreTabsLabel')} ${String(moreTabBadgeCount)}, ${t('detail.moreTabsAria')}`
                        : t('detail.moreTabsAria')
                  }
                  data-testid="project-tabs-more-trigger"
                  data-active-tab={isMoreTabActive ? effectiveView : undefined}
                  className={cn(
                    'relative inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                    isMoreTabActive
                      ? 'bg-primary/15 text-primary'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                >
                  <span>{isMoreTabActive ? activeSectionLabel : t('detail.moreTabsLabel')}</span>
                  {!isMoreTabActive && moreTabBadgeCount > 0 && (
                    <Badge
                      variant="secondary"
                      className="h-4.5 px-1.5 text-xs tabular-nums"
                      data-testid="project-tabs-more-badge"
                    >
                      {String(moreTabBadgeCount)}
                    </Badge>
                  )}
                  <NavIcon name="expand" className="size-3.5 shrink-0" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-56" data-testid="project-tabs-more-menu">
                  <DropdownMenuItem
                    onClick={() => handleViewChange('triage')}
                    data-testid="view-toggle-triage"
                    aria-current={view === 'triage' ? 'page' : undefined}
                    className={cn(
                      'justify-between max-md:min-h-11',
                      view === 'triage' && 'bg-primary/10 font-medium text-primary',
                    )}
                  >
                    <span>{t('detail.viewTriage')}</span>
                    <span className="inline-flex items-center gap-1.5">
                      {projectTriagePendingCount > 0 && (
                        <Badge
                          variant="secondary"
                          className="h-4.5 px-1.5 text-xs tabular-nums"
                          data-testid="project-triage-tab-badge"
                        >
                          {projectTriagePendingCount}
                        </Badge>
                      )}
                      {view === 'triage' && <ProjectIcon name="check" className="size-3.5" />}
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleViewChange('analytics')}
                    data-testid="view-toggle-analytics"
                    aria-current={view === 'analytics' ? 'page' : undefined}
                    className={cn(
                      'justify-between max-md:min-h-11',
                      view === 'analytics' && 'bg-primary/10 font-medium text-primary',
                    )}
                  >
                    <span>{t('detail.viewAnalytics')}</span>
                    {view === 'analytics' && <ProjectIcon name="check" className="size-3.5" />}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleViewChange('portal')}
                    data-testid="view-toggle-portal"
                    aria-current={view === 'portal' ? 'page' : undefined}
                    className={cn(
                      'justify-between max-md:min-h-11',
                      view === 'portal' && 'bg-primary/10 font-medium text-primary',
                    )}
                  >
                    <span>{t('detail.viewPortal')}</span>
                    {view === 'portal' && <ProjectIcon name="check" className="size-3.5" />}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleViewChange('proofs')}
                    data-testid="view-toggle-proofs"
                    aria-current={view === 'proofs' ? 'page' : undefined}
                    className={cn(
                      'justify-between max-md:min-h-11',
                      view === 'proofs' && 'bg-primary/10 font-medium text-primary',
                    )}
                  >
                    <span>{t('detail.viewProofs')}</span>
                    {view === 'proofs' && <ProjectIcon name="check" className="size-3.5" />}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleViewChange('site_logs')}
                    data-testid="view-toggle-site-logs"
                    aria-current={view === 'site_logs' ? 'page' : undefined}
                    className={cn(
                      'justify-between max-md:min-h-11',
                      view === 'site_logs' && 'bg-primary/10 font-medium text-primary',
                    )}
                  >
                    <span>{t('detail.viewSiteLogs')}</span>
                    {view === 'site_logs' && <ProjectIcon name="check" className="size-3.5" />}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleViewChange('snags_warranty')}
                    data-testid="view-toggle-snags-warranty"
                    aria-current={view === 'snags_warranty' ? 'page' : undefined}
                    className={cn(
                      'justify-between max-md:min-h-11',
                      view === 'snags_warranty' && 'bg-primary/10 font-medium text-primary',
                    )}
                  >
                    <span>{t('detail.viewSnagsWarranty')}</span>
                    {view === 'snags_warranty' && <ProjectIcon name="check" className="size-3.5" />}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleViewChange('punch_handover')}
                    data-testid="view-toggle-punch-handover"
                    aria-current={view === 'punch_handover' ? 'page' : undefined}
                    className={cn(
                      'justify-between max-md:min-h-11',
                      view === 'punch_handover' && 'bg-primary/10 font-medium text-primary',
                    )}
                  >
                    <span>{t('detail.viewPunchHandover')}</span>
                    {view === 'punch_handover' && <ProjectIcon name="check" className="size-3.5" />}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleViewChange('equipment')}
                    data-testid="view-toggle-equipment"
                    aria-current={view === 'equipment' ? 'page' : undefined}
                    className={cn(
                      'justify-between max-md:min-h-11',
                      view === 'equipment' && 'bg-primary/10 font-medium text-primary',
                    )}
                  >
                    <span>{t('detail.viewEquipment')}</span>
                    {view === 'equipment' && <ProjectIcon name="check" className="size-3.5" />}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => handleViewChange('drawings')}
                    data-testid="view-toggle-drawings"
                    aria-current={view === 'drawings' ? 'page' : undefined}
                    className={cn(
                      'justify-between max-md:min-h-11',
                      view === 'drawings' && 'bg-primary/10 font-medium text-primary',
                    )}
                  >
                    <span>{t('detail.viewDrawings')}</span>
                    {view === 'drawings' && <ProjectIcon name="check" className="size-3.5" />}
                  </DropdownMenuItem>
                  {project.canManage && (
                    <DropdownMenuItem
                      onClick={() => handleViewChange('subcontracts')}
                      data-testid="view-toggle-subcontracts"
                      aria-current={effectiveView === 'subcontracts' ? 'page' : undefined}
                      className={cn(
                        'justify-between max-md:min-h-11',
                        effectiveView === 'subcontracts' && 'bg-primary/10 font-medium text-primary',
                      )}
                    >
                      <span>{t('detail.viewSubcontracts')}</span>
                      {effectiveView === 'subcontracts' && <ProjectIcon name="check" className="size-3.5" />}
                    </DropdownMenuItem>
                  )}
                  {project.canManage && (
                    <DropdownMenuItem
                      onClick={() => handleViewChange('material-receipts')}
                      data-testid="view-toggle-material-receipts"
                      aria-current={effectiveView === 'material-receipts' ? 'page' : undefined}
                      className={cn(
                        'justify-between max-md:min-h-11',
                        effectiveView === 'material-receipts' && 'bg-primary/10 font-medium text-primary',
                      )}
                    >
                      <span>{t('detail.viewMaterialReceipts')}</span>
                      {effectiveView === 'material-receipts' && (
                        <ProjectIcon name="check" className="size-3.5" />
                      )}
                    </DropdownMenuItem>
                  )}
                  {automationsTabEnabled && (
                    <DropdownMenuItem
                      onClick={() => handleViewChange('automations')}
                      data-testid="view-toggle-automations"
                      aria-current={view === 'automations' ? 'page' : undefined}
                      className={cn(
                        'justify-between max-md:min-h-11',
                        view === 'automations' && 'bg-primary/10 font-medium text-primary',
                      )}
                    >
                      <span>{t('detail.viewAutomations')}</span>
                      <span className="inline-flex items-center gap-1.5">
                        {pendingAutomationProposalsCount > 0 && (
                          <Badge
                            variant="proposal"
                            className="h-4.5 px-1.5 text-xs tabular-nums"
                            data-testid="project-automations-tab-badge"
                          >
                            {String(pendingAutomationProposalsCount)}
                          </Badge>
                        )}
                        {view === 'automations' && <ProjectIcon name="check" className="size-3.5" />}
                      </span>
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  {cyclesEnabled && (
                    <DropdownMenuItem
                      onClick={() => setCyclesExpanded((prev) => !prev)}
                      data-testid="project-tab-cycles"
                      className={cn(
                        'justify-between max-md:min-h-11',
                        cyclesExpanded && 'bg-accent font-medium text-foreground',
                      )}
                    >
                      <span>{t('detail.cyclesTab')}</span>
                      {cyclesExpanded && <ProjectIcon name="check" className="size-3.5" />}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    onClick={() => setMilestonesOpen(true)}
                    data-testid="project-milestones-button"
                    className="justify-between max-md:min-h-11"
                  >
                    <span>{t('softwareMeta.milestonesButton')}</span>
                    {(board.milestones?.length ?? 0) > 0 && (
                      <Badge variant="outline" className="h-4.5 px-1.5 text-xs tabular-nums">
                        {String(board.milestones?.length ?? 0)}
                      </Badge>
                    )}
                  </DropdownMenuItem>
                  {(view === 'board' || view === 'list' || view === 'table') &&
                    (board.milestones?.length ?? 0) > 0 && (
                      <DropdownMenuItem
                        onClick={() => setMilestonesStripOpen((prev) => !prev)}
                        data-testid="project-milestones-strip-toggle"
                        className={cn(
                          'justify-between max-md:min-h-11',
                          (milestonesStripOpen || Boolean(milestoneFilter)) && 'bg-accent font-medium text-foreground',
                        )}
                      >
                        <span>{t('detail.milestonesStripToggle')}</span>
                        {(milestonesStripOpen || Boolean(milestoneFilter)) && (
                          <ProjectIcon name="check" className="size-3.5" />
                        )}
                      </DropdownMenuItem>
                    )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : (
            <div
              className="order-3 flex w-full items-center gap-1.5 text-xs font-medium text-foreground md:order-2 md:w-auto md:flex-1"
              data-testid="project-accordion-section-indicator"
            >
              <span>{activeSectionLabel}</span>
              {isWorkItemsView && (
                <Badge
                  variant="secondary"
                  className="h-4.5 min-w-5 justify-center px-1.5 text-xs tabular-nums"
                  data-testid="project-work-items-count"
                >
                  {String(totalTaskCount)}
                </Badge>
              )}
              {cyclesEnabled && (
                <button
                  type="button"
                  aria-expanded={cyclesExpanded}
                  onClick={() => setCyclesExpanded((prev) => !prev)}
                  data-testid="project-tab-cycles"
                  className={cn(
                    'ml-1 inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                    cyclesExpanded
                      ? 'bg-accent text-foreground'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                >
                  <span>{t('detail.cyclesTab')}</span>
                </button>
              )}
            </div>
          )}

          <div className="order-2 flex shrink-0 items-center gap-1.5 md:order-3">
            {messengerEnabled && (
              <Link
                to={messengerObjectThreadPath(slug, 'project', project.id) as never}
                aria-label={t('messenger.discuss')}
                data-testid="project-discuss-messenger-link"
                className={cn(
                  buttonVariants({ variant: 'outline', size: 'sm' }),
                  'min-h-11 min-w-11 gap-1 px-2.5 text-xs md:h-7 md:min-h-0 md:min-w-0',
                )}
              >
                <NavIcon name="messenger" className="size-3.5 shrink-0" />
                <span className="hidden sm:inline">{t('messenger.discuss')}</span>
              </Link>
            )}

            <Button
              type="button"
              variant={handoverPackOpen ? 'secondary' : 'outline'}
              size="sm"
              aria-expanded={handoverPackOpen}
              aria-label={t('handoverPack.triggerAria')}
              onClick={() => setHandoverPackOpen(true)}
              data-testid="project-handover-pack-trigger"
              className="min-h-11 min-w-11 gap-1 px-2.5 text-xs md:h-7 md:min-h-0 md:min-w-0"
            >
              <ProjectIcon name="checklist" className="size-3.5 shrink-0" />
              <span className="hidden sm:inline">{t('handoverPack.trigger')}</span>
            </Button>

            <Button
              type="button"
              variant={infoDrawerOpen ? 'secondary' : 'outline'}
              size="sm"
              aria-expanded={infoDrawerOpen}
              aria-label={t('inspector.triggerAria')}
              onClick={() => setInfoDrawerOpen((prev) => !prev)}
              data-testid="project-info-drawer-trigger"
              className="min-h-11 min-w-11 gap-1 px-2.5 text-xs md:h-7 md:min-h-0 md:min-w-0"
            >
              <NavIcon name="info" className="size-3.5 shrink-0" />
              <span className="hidden sm:inline">{t('inspector.trigger')}</span>
            </Button>

            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label={t('detail.projectActionsMenu')}
                data-testid="project-actions-menu-trigger"
                className="relative inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7 md:min-h-0 md:min-w-0"
              >
                <svg viewBox="0 0 16 16" className="size-4" fill="currentColor" aria-hidden="true">
                  <circle cx="3" cy="8" r="1.25" />
                  <circle cx="8" cy="8" r="1.25" />
                  <circle cx="13" cy="8" r="1.25" />
                </svg>
                {pendingAutomationProposalsCount > 0 && (
                  <span className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" aria-hidden="true" />
                )}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuItem
                  onClick={() => setWeeklyStatusOpen((prev) => !prev)}
                  data-testid="project-weekly-status-menu-item"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="calendar" />
                  <span>{t('weeklyStatus.ask')}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setHandoverPackOpen(true)}
                  data-testid="project-handover-pack-menu-item"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="checklist" />
                  <span>{t('handoverPack.trigger')}</span>
                </DropdownMenuItem>
                {canOpenAcceptance && (
                  <DropdownMenuItem
                    onClick={() => setAcceptanceOpen(true)}
                    data-testid="project-acceptance-menu-item"
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="file" />
                    <span>{t('acceptance.openBtn')}</span>
                  </DropdownMenuItem>
                )}
                {project.canWrite && project.status !== 'archived' && (
                  <DropdownMenuItem
                    onClick={() => openProposeSource(null)}
                    data-testid="propose-tasks-from-source-button"
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="bot" />
                    <span>{t('detail.proposeFromSource')}</span>
                  </DropdownMenuItem>
                )}
                {project.canWrite && (
                  <DropdownMenuItem
                    onClick={() => setAttachOpen(true)}
                    data-testid="attach-task-button"
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="link" />
                    <span>{t('detail.addExisting')}</span>
                  </DropdownMenuItem>
                )}
                {project.canWrite && project.status !== 'archived' && (board.issueTemplates?.length ?? 0) > 0 && (
                  <DropdownMenuItem
                    onClick={() => setCreateFromTemplateOpen(true)}
                    data-testid="project-new-from-template-button"
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="file" />
                    <span>{t('softwareMeta.newFromTemplateButton')}</span>
                  </DropdownMenuItem>
                )}
                {project.canWrite && project.visibility !== 'private' && (
                  <DropdownMenuItem
                    onClick={() => setSaveTemplateOpen(true)}
                    data-testid="save-as-template-button"
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="template" />
                    <span>{t('detail.saveAsTemplate')}</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                {project.canManage && project.status !== 'archived' && (
                  <DropdownMenuItem
                    onClick={() => setColumnsOpen(true)}
                    data-testid="customize-columns-button"
                    className="max-md:min-h-11"
                  >
                    <NavIcon name="settings" />
                    <span>{t('detail.customizeColumns')}</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onClick={() => setLabelsOpen(true)}
                  data-testid="project-labels-button"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="tag" />
                  <span>{t('softwareMeta.labelsButton')}</span>
                </DropdownMenuItem>
                {projectNavMode === 'accordion' && (
                  <>
                    <DropdownMenuItem
                      onClick={() => setMilestonesOpen(true)}
                      data-testid="project-milestones-button"
                      className="max-md:min-h-11"
                    >
                      <ProjectIcon name="target" />
                      <span>{t('softwareMeta.milestonesButton')}</span>
                    </DropdownMenuItem>
                    {(view === 'board' || view === 'list' || view === 'table') &&
                      (board.milestones?.length ?? 0) > 0 && (
                        <DropdownMenuItem
                          onClick={() => setMilestonesStripOpen((prev) => !prev)}
                          data-testid="project-milestones-strip-toggle"
                          className="justify-between max-md:min-h-11"
                        >
                          <span>{t('detail.milestonesStripToggle')}</span>
                          {(milestonesStripOpen || Boolean(milestoneFilter)) && (
                            <ProjectIcon name="check" className="size-3.5" />
                          )}
                        </DropdownMenuItem>
                      )}
                  </>
                )}
                <DropdownMenuItem
                  onClick={() => setIssueTemplatesOpen(true)}
                  data-testid="project-issue-templates-button"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="template" />
                  <span>{t('softwareMeta.issueTemplatesButton')}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setPlaybooksOpen(true)}
                  data-testid="project-playbooks-button"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="checklist" />
                  <span>{t('playbooks.toolbarButton')}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setAutomationsOpen(true)}
                  data-testid="project-automations-button"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="repeat" />
                  <span className="flex-1">{t('automations.toolbarButton')}</span>
                  {pendingAutomationProposalsCount > 0 && (
                    <Badge variant="proposal" className="tabular-nums" data-testid="project-automations-pending-count">
                      {String(pendingAutomationProposalsCount)}
                    </Badge>
                  )}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setSettingsOpen(true)}
                  data-testid="project-settings-button"
                  className="max-md:min-h-11"
                >
                  <NavIcon name="settings" />
                  <span>{t('detail.settingsTeam')}</span>
                </DropdownMenuItem>
                {githubEnabled && canConfigureGithub && (
                  <DropdownMenuItem
                    onClick={() => setGithubOpen(true)}
                    data-testid="project-github-menu-item"
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="link" />
                    <span>{t('github.detailActivePill')}</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() => setCustomizeNavOpen(true)}
                  data-testid="project-header-customize-nav"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="filters" />
                  <span>{tNav('projectNavCustomize.trigger')}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            {project.canWrite && project.status !== 'archived' && (
              <Button
                type="button"
                size="sm"
                onClick={() => setQuickAddOpen(true)}
                data-testid="project-header-add-task-button"
                className="min-h-11 gap-1 px-2.5 text-xs md:h-7 md:min-h-0"
              >
                <ProjectIcon name="plus" className="size-3.5" />
                <span>{t('detail.addTaskButton')}</span>
              </Button>
            )}
          </div>
        </div>
      </header>

      {isWorkItemsView && (
        <ProjectWorkToolbar
            view={view as ProjectWorkViewMode}
            onViewChange={(next) => handleViewChange(next)}
            search={bar.search}
            onSearchChange={(nextSearch) => setBar((prev) => ({ ...prev, search: nextSearch }))}
            savedViews={projectSavedViews}
            activeSavedViewId={toolbarActiveSavedViewId}
            onSelectSavedView={(saved) => {
              if (!saved) {
                const restored = resolveSavedViewDeselectState(preSavedViewSnapshotRef.current, view, {
                  bar: EMPTY_TASK_FILTER,
                  sort: null,
                  positionId: '',
                  includeCancelled: false,
                  timelinePositionId: '',
                  timelineIncludeCancelled: false,
                  priorityFilters: [],
                  issueTypeFilters: [],
                  labelFilters: [],
                  milestoneFilter: '',
                  cycleFilter: { mode: 'all' },
                  customFieldFilters: [],
                  sortByCustomFieldId: '',
                  sortDirection: 'asc',
                });
                preSavedViewSnapshotRef.current = null;
                setSelectedSavedViewId(null);
                userPickedView.current = true;
                const applyRestoredSavedView = () => {
                  setView(restored.view);
                  setBar(restored.filters.bar);
                  setSort(restored.filters.sort);
                  setPositionId(restored.filters.positionId);
                  setIncludeCancelled(restored.filters.includeCancelled);
                  setTimelinePositionId(restored.filters.timelinePositionId);
                  setTimelineIncludeCancelled(restored.filters.timelineIncludeCancelled);
                  setPriorityFilters(restored.filters.priorityFilters);
                  setIssueTypeFilters(restored.filters.issueTypeFilters);
                  setLabelFilters(restored.filters.labelFilters);
                  setMilestoneFilter(restored.filters.milestoneFilter);
                  setCycleFilter(restored.filters.cycleFilter);
                  setCustomFieldFilters(restored.filters.customFieldFilters);
                  setSortByCustomFieldId(restored.filters.sortByCustomFieldId);
                  setSortDirection(restored.filters.sortDirection);
                  setSelectedTaskIds([]);
                  setKernelViewClearKey((n) => n + 1);
                  lastSelectedTaskIdRef.current = null;
                };
                if (restored.view !== view) {
                  runViewTransition(applyRestoredSavedView, {
                    cardMorph:
                      (view === 'board' || view === 'list') &&
                      (restored.view === 'board' || restored.view === 'list'),
                    focusTarget: resolveViewFocusTarget(),
                  });
                } else {
                  applyRestoredSavedView();
                }
                return;
              }
              if (toolbarActiveSavedViewId === null) {
                preSavedViewSnapshotRef.current = {
                  view,
                  filters: {
                    bar,
                    sort,
                    positionId,
                    includeCancelled,
                    timelinePositionId,
                    timelineIncludeCancelled,
                    priorityFilters: [...priorityFilters],
                    issueTypeFilters: [...issueTypeFilters],
                    labelFilters: [...labelFilters],
                    milestoneFilter,
                    cycleFilter,
                    customFieldFilters: [...customFieldFilters],
                    sortByCustomFieldId,
                    sortDirection,
                  },
                };
              }
              setSelectedSavedViewId(saved.id);
              applySavedView({ viewMode: saved.viewMode, filters: saved.filters, sort: saved.sort });
            }}
            canEdit={project.canWrite && project.status !== 'archived'}
            onOpenWeeklyStatus={() => setWeeklyStatusOpen((prev) => !prev)}
            onOpenProposeFromSource={
              project.canWrite && project.status !== 'archived' ? () => openProposeSource(null) : undefined
            }
            onToggleCalendarSchedule={
              view === 'calendar' ? () => setCalendarVyPanelOpen((prev) => !prev) : undefined
            }
            rollupsSlot={
              (view === 'board' || view === 'list') && activeRollups.length > 0 ? (
                <Popover>
                  <PopoverTrigger
                    data-testid="project-rollups-toggle"
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 gap-1.5 px-2.5 text-xs md:min-h-7"
                      />
                    }
                  >
                    <NavIcon name="reports" className="size-3.5 shrink-0" />
                    <span>{t('workToolbar.rollupsTrigger', { count: String(activeRollups.length) })}</span>
                  </PopoverTrigger>
                  <PopoverContent
                    data-testid="project-rollups-popover"
                    align="end"
                    className="w-80 max-w-[calc(100vw-2rem)] space-y-2 p-3"
                  >
                    <PopoverTitle className="text-xs font-semibold">{t('workToolbar.rollupsTitle')}</PopoverTitle>
                    <div data-testid="project-custom-field-rollups-bar" className="flex flex-col gap-1.5">
                      {activeRollups.map((r) => (
                        <div
                          key={`${r.fieldId}:${r.currencyCode ?? 'number'}`}
                          data-testid={`project-rollup-pill-${r.fieldId}${r.currencyCode ? `-${r.currencyCode}` : ''}`}
                          className="flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
                        >
                          <span className="font-medium text-foreground">{r.fieldName}:</span>
                          <span className="text-muted-foreground">
                            {t('customFields.rollupSum')}{' '}
                            <span className="font-medium tabular-nums text-foreground">
                              {formatCustomFieldMoneyDisplay(r.sum, r.currencyCode)}
                            </span>
                          </span>
                          <span className="text-muted-foreground" aria-hidden="true">
                            ·
                          </span>
                          <span className="text-muted-foreground">
                            {t('customFields.rollupAvg')}{' '}
                            <span className="font-medium tabular-nums text-foreground">
                              {formatCustomFieldMoneyDisplay(r.avg, r.currencyCode)}
                            </span>
                          </span>
                          <span className="text-muted-foreground">
                            ({t('customFields.rollupCount', { count: String(r.count) })})
                          </span>
                        </div>
                      ))}
                    </div>
                  </PopoverContent>
                </Popover>
              ) : undefined
            }
            showExportCsv={true}
            exportCsvDisabled={tasks.length === 0}
            onExportCsv={handleExportCsv}
            onOpenImport={
              project.canWrite && project.status !== 'archived' ? () => setImportOpen(true) : undefined
            }
            searchInputRef={inlineSearchRef}
            disableBuiltInSearchShortcut
            onOpenShortcuts={() => setShortcutsOpen(true)}
            filterSlot={
              <Popover open={filterPopoverOpen} onOpenChange={setFilterPopoverOpen}>
                <PopoverTrigger
                  data-testid="project-filter-button"
                  aria-label={
                    activeFilterChips.length > 0
                      ? t('filterPopover.buttonCount', { count: String(activeFilterChips.length) })
                      : t('filterPopover.button')
                  }
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={cn(
                        'min-h-11 gap-1.5 px-2.5 text-xs md:min-h-7',
                        activeFilterChips.length > 0 && 'border-primary/40 bg-primary/5 text-primary',
                      )}
                    />
                  }
                >
                  <ProjectIcon name="filters" className="size-3.5 shrink-0" />
                  <span>{t('filterPopover.button')}</span>
                  {activeFilterChips.length > 0 && (
                    <span
                      data-testid="project-filter-count"
                      className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums"
                    >
                      {activeFilterChips.length}
                    </span>
                  )}
                </PopoverTrigger>
                <PopoverContent
                  data-testid="project-filter-popover"
                  align="end"
                  className="max-h-[min(75vh,36rem)] w-96 max-w-[calc(100vw-2rem)] overflow-y-auto p-4"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
                    <PopoverTitle className="text-xs font-semibold">{t('filterPopover.title')}</PopoverTitle>
                    {activeFilterChips.length > 0 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={clearAllProjectFilters}
                        data-testid="project-filter-popover-clear"
                        className="h-auto min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-6"
                      >
                        {t('filterPopover.clearAll')}
                      </Button>
                    )}
                  </div>

                  <div className="mt-3 space-y-3">
                    {(view === 'board' || view === 'list' || view === 'table' || view === 'calendar') && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium text-muted-foreground">
                          {t('filterPopover.sectionQuick')}
                        </p>
                        <TaskFilterBar
                          idPrefix="project-tasks-filter"
                          bar={bar}
                          setBar={setBar}
                          sort={sort}
                          setSort={(nextSort) => {
                            setSort(nextSort);
                            if (nextSort !== null) {
                              setSortByCustomFieldId('');
                            }
                          }}
                          extraSortOptions={extraSortOptions}
                          positions={filterPositions}
                        />
                      </div>
                    )}

                    <div className="space-y-2 border-t border-border pt-3">
                      <p className="text-xs font-medium text-muted-foreground">
                        {t('filterPopover.sectionAttributes')}
                      </p>
                      <div className="flex flex-col gap-1">
                        <Label
                          htmlFor={view === 'timeline' ? 'project-timeline-seat-filter' : 'project-seat-filter'}
                          className="text-xs text-subtle-foreground"
                        >
                          {t('detail.positionFilter')}
                        </Label>
                        <NativeSelect
                          id={view === 'timeline' ? 'project-timeline-seat-filter' : 'project-seat-filter'}
                          data-testid={view === 'timeline' ? 'timeline-seat-filter' : 'project-seat-filter'}
                          aria-label={t('detail.positionFilter')}
                          value={view === 'timeline' ? timelinePositionId : positionId}
                          onChange={(e) =>
                            view === 'timeline'
                              ? setTimelinePositionId(e.target.value)
                              : setPositionId(e.target.value)
                          }
                          className="w-full text-xs [&>select]:min-h-11 sm:[&>select]:min-h-8"
                        >
                          <NativeSelectOption value="">{t('detail.allPositions')}</NativeSelectOption>
                          <NativeSelectOption value="root">{t('detail.rootPosition')}</NativeSelectOption>
                          {seats.map((seat) => (
                            <NativeSelectOption key={seat.id} value={seat.id}>
                              {seatOptionLabel(seat, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix'))}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>

                      <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground sm:min-h-8">
                        <Checkbox
                          data-testid={
                            view === 'timeline' ? 'timeline-include-cancelled' : 'project-include-cancelled'
                          }
                          checked={view === 'timeline' ? timelineIncludeCancelled : includeCancelled}
                          onCheckedChange={(checked) =>
                            view === 'timeline'
                              ? setTimelineIncludeCancelled(checked === true)
                              : setIncludeCancelled(checked === true)
                          }
                        />
                        <span>{t('detail.includeCancelled')}</span>
                      </label>

                      {(view === 'board' || view === 'list' || view === 'table' || view === 'calendar') &&
                        (() => {
                          const singlePriority = priorityFilters.length === 1 ? priorityFilters[0] : undefined;
                          const singleIssueType = issueTypeFilters.length === 1 ? issueTypeFilters[0] : undefined;
                          return (
                            <div className="flex flex-wrap items-center gap-2 pt-1">
                              <ToolbarMultiFilterPopover
                                triggerTestId="project-priority-filter"
                                popoverTestId="project-priority-filter-popover"
                                title={t('softwareMeta.priorityLabel')}
                                triggerText={
                                  singlePriority !== undefined
                                    ? t(`softwareMeta.priorities.${singlePriority}`)
                                    : priorityFilters.length > 1
                                      ? t('softwareMeta.priorityFilterSelected', {
                                          count: String(priorityFilters.length),
                                        })
                                      : t('softwareMeta.filters.priorityAll')
                                }
                                triggerAriaLabel={
                                  singlePriority !== undefined
                                    ? `${t('softwareMeta.priorityLabel')}: ${t(`softwareMeta.priorities.${singlePriority}`)}`
                                    : undefined
                                }
                                options={PROJECT_TASK_PRIORITIES.map((p) => ({
                                  value: p,
                                  label: t(`softwareMeta.priorities.${p}`),
                                  testId: `project-priority-option-${p}`,
                                  leading:
                                    p === 'none' ? (
                                      <span className="size-3.5 shrink-0" aria-hidden="true" />
                                    ) : (
                                      <ProjectIcon
                                        name={PRIORITY_ICON_NAME[p]}
                                        className="size-3.5 shrink-0 text-muted-foreground"
                                        aria-hidden="true"
                                      />
                                    ),
                                }))}
                                selected={priorityFilters}
                                onToggle={(p, checked) =>
                                  setPriorityFilters((prev) => toggleFilterSelection(prev, p, checked))
                                }
                              />

                              <ToolbarMultiFilterPopover
                                triggerTestId="project-issue-type-filter"
                                popoverTestId="project-issue-type-filter-popover"
                                title={t('softwareMeta.issueTypeLabel')}
                                triggerText={
                                  singleIssueType !== undefined
                                    ? t(`softwareMeta.issueTypes.${singleIssueType}`)
                                    : issueTypeFilters.length > 1
                                      ? t('softwareMeta.issueTypeFilterSelected', {
                                          count: String(issueTypeFilters.length),
                                        })
                                      : t('softwareMeta.filters.issueTypeAll')
                                }
                                triggerAriaLabel={
                                  singleIssueType !== undefined
                                    ? `${t('softwareMeta.issueTypeLabel')}: ${t(`softwareMeta.issueTypes.${singleIssueType}`)}`
                                    : undefined
                                }
                                options={PROJECT_TASK_ISSUE_TYPES.map((kind) => ({
                                  value: kind,
                                  label: t(`softwareMeta.issueTypes.${kind}`),
                                  testId: `project-issue-type-option-${kind}`,
                                  leading:
                                    kind === 'task' ? (
                                      <span className="size-3.5 shrink-0" aria-hidden="true" />
                                    ) : (
                                      <ProjectIcon
                                        name={ISSUE_TYPE_ICON_NAME[kind]}
                                        className="size-3.5 shrink-0 text-muted-foreground"
                                        aria-hidden="true"
                                      />
                                    ),
                                }))}
                                selected={issueTypeFilters}
                                onToggle={(kind, checked) =>
                                  setIssueTypeFilters((prev) => toggleFilterSelection(prev, kind, checked))
                                }
                              />

                              {(board.labels?.length ?? 0) > 0 && (
                                <ToolbarMultiFilterPopover
                                  triggerTestId="project-label-filter"
                                  popoverTestId="project-label-filter-popover"
                                  title={t('softwareMeta.labelsLabel')}
                                  triggerText={
                                    labelFilters.length > 0
                                      ? t('softwareMeta.labelsFilterSelected', {
                                          count: String(labelFilters.length),
                                        })
                                      : t('softwareMeta.filters.labelAll')
                                  }
                                  options={(board.labels ?? []).map((label) => ({
                                    value: label.id,
                                    label: label.name,
                                    leading: (
                                      <span
                                        className={`size-2 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[label.colorToken]}`}
                                      />
                                    ),
                                  }))}
                                  selected={labelFilters}
                                  onToggle={(labelId, checked) =>
                                    setLabelFilters((prev) => toggleFilterSelection(prev, labelId, checked))
                                  }
                                />
                              )}

                              {((board.milestones?.length ?? 0) > 0 || Boolean(milestoneFilter)) && (
                                <div className="flex min-w-36 items-center gap-2">
                                  <Label htmlFor="project-milestone-filter" className="sr-only">
                                    {t('softwareMeta.milestonesLabel')}
                                  </Label>
                                  <NativeSelect
                                    id="project-milestone-filter"
                                    data-testid="project-milestone-filter"
                                    aria-label={t('softwareMeta.milestonesLabel')}
                                    value={milestoneFilter}
                                    onChange={(e) => setMilestoneFilter(e.target.value)}
                                    className="w-full text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
                                  >
                                    <NativeSelectOption value="">
                                      {t('softwareMeta.filters.milestoneAll')}
                                    </NativeSelectOption>
                                    {milestoneFilter &&
                                      !(board.milestones ?? []).some((m) => m.id === milestoneFilter) && (
                                        <NativeSelectOption value={milestoneFilter}>
                                          {milestoneFilter}
                                        </NativeSelectOption>
                                      )}
                                    {(board.milestones ?? []).map((ms) => (
                                      <NativeSelectOption key={ms.id} value={ms.id}>
                                        {ms.name}
                                      </NativeSelectOption>
                                    ))}
                                  </NativeSelect>
                                </div>
                              )}

                              {(board.customFields?.length ?? 0) > 0 && (
                                <ProjectCustomFieldsFilterPopover
                                  fields={board.customFields ?? []}
                                  value={customFieldFilters}
                                  onChange={setCustomFieldFilters}
                                />
                              )}

                              {(priorityFilters.length > 0 ||
                                issueTypeFilters.length > 0 ||
                                labelFilters.length > 0 ||
                                milestoneFilter ||
                                customFieldFilters.length > 0) && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => {
                                    setPriorityFilters([]);
                                    setIssueTypeFilters([]);
                                    setLabelFilters([]);
                                    setMilestoneFilter('');
                                    setCustomFieldFilters([]);
                                    setSavedViewClearKey((n) => n + 1);
                                  }}
                                  data-testid="project-software-filters-clear"
                                  className="min-h-11 md:min-h-8"
                                >
                                  {t('softwareMeta.filters.clearAll')}
                                </Button>
                              )}
                            </div>
                          );
                        })()}
                    </div>

                    <div className="space-y-2 border-t border-border pt-3">
                      <p className="text-xs font-medium text-muted-foreground">
                        {t('filterPopover.sectionViews')}
                      </p>
                      <ProjectSavedViewsBar
                        slug={slug}
                        projectId={project.id}
                        viewMode={toProjectSavedViewMode(view)}
                        filters={currentSavedViewFilters}
                        sort={currentSavedViewSort}
                        onApply={applySavedView}
                        clearKey={savedViewClearKey}
                        archived={project.status === 'archived'}
                        activeId={activeSavedViewId}
                        onActiveIdChange={setSelectedSavedViewId}
                      />
                      {(view === 'board' || view === 'list' || view === 'table' || view === 'calendar') && (
                        <ViewTabs
                          scope="kernel.task"
                          filters={filters}
                          sort={kernelTaskSort}
                          onApply={applyKernelView}
                          clearKey={kernelViewClearKey}
                        />
                      )}
                    </div>
                  </div>
                </PopoverContent>
              </Popover>
            }
            displaySlot={
              <ProjectDisplayPopover
                prefs={displayPrefs}
                actions={displayPrefsActions}
                view={
                  view === 'board' ||
                  view === 'list' ||
                  view === 'table' ||
                  view === 'calendar' ||
                  view === 'timeline'
                    ? view
                    : 'board'
                }
                open={displayPopoverOpen}
                onOpenChange={setDisplayPopoverOpen}
                sortValue={taskSortValue(sort)}
                sortOptions={displaySortOptions}
                onSortChange={(nextVal) => {
                  const nextSort = taskSortOfValue(
                    nextVal,
                    extraSortOptions.map((o) => o.value),
                  );
                  setSort(nextSort);
                  if (nextSort !== null) {
                    setSortByCustomFieldId('');
                    setSortDirection('asc');
                  }
                }}
                includeCancelled={view === 'timeline' ? timelineIncludeCancelled : includeCancelled}
                onIncludeCancelledChange={(checked) =>
                  view === 'timeline' ? setTimelineIncludeCancelled(checked) : setIncludeCancelled(checked)
                }
                customFields={activeCustomFields}
                sortByCustomFieldId={sortByCustomFieldId}
                sortDirection={sortDirection}
                onCustomFieldSortChange={(nextId) => {
                  setSortByCustomFieldId(nextId);
                  if (nextId) {
                    setSort(null);
                  } else {
                    setSortDirection('asc');
                  }
                }}
                onSortDirectionToggle={() => setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
                spreadsheetProjectId={project.id}
              />
            }
          />
      )}

      {isWorkItemsView && (
        <ProjectActiveFilterChips
          chips={activeFilterChips}
          onAddFilter={() => setFilterPopoverOpen(true)}
          onClearAll={clearAllProjectFilters}
        />
      )}

      <div className="space-y-3 px-3 py-3 md:px-4">
        {project.visibility !== 'private' && (
          <div className="flex flex-wrap items-center gap-2 empty:hidden">
            <ProjectAcceptanceSignHandoff
              project={{ id: project.id, name: project.name, status: project.status }}
              completedTasks={completedTasks}
              boardFiltered={boardFiltered}
              canEdit={project.canWrite}
              open={acceptanceOpen}
              onOpenChange={setAcceptanceOpen}
              hideOpenButton={true}
            />
          </div>
        )}

        {weeklyStatusOpen && (
          <ProjectWeeklyStatus
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectStatus={project.status}
            projectVisibility={project.visibility}
            canManage={project.canManage}
            otherMemberCount={otherMemberCount}
            open={weeklyStatusOpen}
            onOpenChange={setWeeklyStatusOpen}
            hideTrigger={true}
          />
        )}

        {cyclesEnabled && cyclesExpanded && (
          <ProjectCyclesPanel
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectStatus={project.status}
            canManage={project.canManage}
            pointsEnabled={pointsEnabled}
            cycles={cyclesQuery.data?.cycles ?? []}
            backlogTaskCount={cyclesQuery.data?.backlogTaskCount ?? 0}
            cyclesError={cyclesQuery.isError ? cyclesQuery.error : undefined}
            onRetryCycles={() => void cyclesQuery.refetch()}
            metrics={cycleMetricsQuery.data}
            metricsError={cycleMetricsQuery.isError ? cycleMetricsQuery.error : undefined}
            onRetryMetrics={() => void cycleMetricsQuery.refetch()}
            cycleFilter={validCycleFilter}
            selectedMetricsCycleId={validMetricsCycleId}
            onSelectMetricsCycleId={setSelectedMetricsCycleId}
            onCycleFilterChange={setCycleFilter}
          />
        )}

        {(view === 'board' || view === 'list' || view === 'table') &&
          (board.milestones?.length ?? 0) > 0 &&
          (milestonesStripOpen || Boolean(milestoneFilter)) && (
            <ProjectMilestonesStrip
              milestones={board.milestones ?? []}
              selectedMilestoneId={milestoneFilter}
              onSelectMilestoneId={setMilestoneFilter}
            />
          )}

        {project.status === 'archived' && (
          <Alert className="border-border bg-muted/40">
            <ProjectIcon name="archive" className="text-muted-foreground" />
            <AlertDescription className="text-xs text-foreground">{t('detail.archivedBanner')}</AlertDescription>
          </Alert>
        )}

        {hiddenByEntityCount > 0 && (
          <Alert className="border-warning/30 bg-warning/10" data-testid="hidden-entity-banner">
            <NavIcon name="info" className="text-warning" />
            <AlertDescription className="text-xs text-foreground">
              {t('detail.hiddenEntitiesBanner', { count: String(hiddenByEntityCount) })}
            </AlertDescription>
          </Alert>
        )}

        {showSeatHint && (
          <Alert className="border-border bg-muted/35" data-testid="seat-hint-banner">
            <ProjectIcon name="users" className="text-muted-foreground" />
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
              <span>{t('detail.seatHint')}</span>
              <Link
                to="/$slug/agents"
                params={{ slug }}
                className="rounded font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {t('detail.openOrgChart')}
              </Link>
            </AlertDescription>
          </Alert>
        )}

      {view === 'analytics' && (
        <ProjectSavedViewsBar
          slug={slug}
          projectId={project.id}
          viewMode="analytics"
          filters={{}}
          sort={null}
          onApply={applySavedView}
          clearKey={savedViewClearKey}
          archived={project.status === 'archived'}
          activeId={activeSavedViewId}
          onActiveIdChange={setSelectedSavedViewId}
        />
      )}

      <div ref={workViewContainerRef} tabIndex={-1} className="space-y-3 outline-none">
      {view === 'comms' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectCommsWorkspace
          key={project.id}
          slug={slug}
          projectId={project.id}
          projectName={project.name}
          projectArchived={project.status === 'archived'}
          canWrite={project.canWrite}
          isOrgAdmin={currentOrgRole === 'owner' || currentOrgRole === 'admin'}
          canManageProject={project.canManage}
          currentUserId={currentUserId}
          members={members}
          tasks={board.tasks}
          initialChannelId={commsChannelId}
          initialThreadId={commsThreadId}
          initialMessageId={commsMessageId}
          initialMessageFocusKey={commsMessageFocusKey}
          onSelectionChange={({ channelId, threadId, messageId }) => {
            setCommsChannelId(channelId);
            setCommsThreadId(threadId);
            setCommsMessageId(messageId ?? null);
            if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function' && window.location?.href) {
              try {
                const url = new URL(window.location.href);
                url.searchParams.set('view', 'comms');
                if (channelId) url.searchParams.set('channelId', channelId);
                else url.searchParams.delete('channelId');
                if (threadId) url.searchParams.set('threadId', threadId);
                else url.searchParams.delete('threadId');
                if (messageId) url.searchParams.set('messageId', messageId);
                else url.searchParams.delete('messageId');
                window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
              } catch {
                // Ignore invalid synthetic test URLs.
              }
            }
          }}
          onOpenTask={(taskId) => {
            handleOpenProjectTaskById(taskId, { fallbackNavigate: true });
          }}
        />
        </Suspense>
      ) : view === 'notes' && showNotesTab ? (
        <RecordNotesPanel
          slug={slug}
          target={{ targetType: 'projects.project', targetId: project.id }}
          headingId={`notes-project-${project.id}`}
          label={tn('panel.toggleOf', { name: project.name })}
          empty={tn('panel.emptyRecord')}
        />
      ) : view === 'portal' ? (
        <div className="space-y-4">
          <Suspense fallback={null}>
            <LazyProjectPortalDocReminderVyCard
              key={`doc-reminder-${project.id}`}
              slug={slug}
              projectId={project.id}
              projectStatus={project.status}
              canWrite={project.canWrite}
            />
          </Suspense>
          <Suspense fallback={<ListSkeleton rows={4} />}>
            <LazyProjectPortalPanel
              key={project.id}
              projectId={project.id}
              projectName={project.name}
              orgName={me.data?.orgs.find((o) => o.slug === slug)?.name}
              projectStatus={project.status}
              slug={slug}
              isOrgAdmin={currentOrgRole === 'owner' || currentOrgRole === 'admin'}
              projectBillingMode={project.billingMode ?? null}
              projectVisibility={project.visibility}
              tasks={resolveTimeTabTasks({
                boardFiltered,
                boardTasks: board.tasks,
                unfilteredTasks: timeTasksQuery.data?.tasks,
              })}
              onOpenTask={(taskId) => {
                handleOpenProjectTaskById(taskId, { fallbackNavigate: false });
              }}
            />
          </Suspense>
        </div>
      ) : view === 'proofs' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectProofsPanel
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectName={project.name}
            projectStatus={project.status}
            canWrite={project.canWrite}
            canManage={project.canManage}
            tasks={resolveTimeTabTasks({
              boardFiltered,
              boardTasks: board.tasks,
              unfilteredTasks: timeTasksQuery.data?.tasks,
            })}
            onOpenTask={(taskId) => {
              handleOpenProjectTaskById(taskId, { fallbackNavigate: false });
            }}
            onOpenPortalTab={() => handleViewChange('portal')}
            advisorSlot={({ projectId: activeProjectId, proof: activeProof, onReload }) =>
              project.canManage && activeProof ? (
                <Suspense fallback={<ListSkeleton rows={2} />}>
                  <LazyProjectProofVyCard
                    projectId={activeProjectId}
                    proof={activeProof}
                    canManage={project.canManage}
                    disabled={project.status === 'archived'}
                    onReload={onReload}
                  />
                </Suspense>
              ) : null
            }
          />
        </Suspense>
      ) : view === 'site_logs' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectSiteLogsPanel
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectName={project.name}
            projectStatus={project.status}
            canWrite={project.canWrite}
            canManage={project.canManage}
            currentUserId={currentUserId}
            onOpenPortalTab={() => handleViewChange('portal')}
            advisorSlot={({ projectId: activeProjectId, onReload }) =>
              canUseSiteLogAdvisor ? (
                <Suspense fallback={<ListSkeleton rows={2} />}>
                  <LazyProjectSiteLogVyCard
                    projectId={activeProjectId}
                    canUse={canUseSiteLogAdvisor}
                    canApply={
                      (project.canManage || project.canWrite) && project.status !== 'archived'
                    }
                    isArchived={project.status === 'archived'}
                    onReload={onReload}
                  />
                </Suspense>
              ) : null
            }
          />
        </Suspense>
      ) : view === 'snags_warranty' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectSnagsWarrantyPanel
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectName={project.name}
            projectStatus={project.status}
            projectCurrency={
              project.budgetCurrency === 'USD' || project.budgetCurrency === 'EUR'
                ? project.budgetCurrency
                : 'VND'
            }
            canWrite={project.canWrite}
            canManage={project.canManage}
            currentUserId={currentUserId}
            tasks={resolveTimeTabTasks({
              boardFiltered,
              boardTasks: board.tasks,
              unfilteredTasks: timeTasksQuery.data?.tasks,
            })}
            members={members}
            onOpenTask={(taskId) => {
              handleOpenProjectTaskById(taskId, { fallbackNavigate: false });
            }}
            onOpenPortalTab={() => handleViewChange('portal')}
          />
        </Suspense>
      ) : view === 'punch_handover' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectPunchHandoverPanel
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectName={project.name}
            projectStatus={project.status}
            projectVisibility={project.visibility}
            canWrite={project.canWrite}
            canManage={project.canManage}
            currentUserId={currentUserId}
            tasks={resolveTimeTabTasks({
              boardFiltered,
              boardTasks: board.tasks,
              unfilteredTasks: timeTasksQuery.data?.tasks,
            })}
            members={members}
            signAppEnabled={signAppEnabled}
            onOpenTask={(taskId) => {
              handleOpenProjectTaskById(taskId, { fallbackNavigate: false });
            }}
            onOpenPortalTab={() => handleViewChange('portal')}
            advisorSlot={({
              projectId: activeProjectId,
              selectedPunchItemId,
              selectedHandoverId,
              onReload,
            }) =>
              project.canWrite || project.canManage ? (
                <Suspense fallback={<ListSkeleton rows={2} />}>
                  <LazyProjectPunchHandoverAdvisor
                    projectId={activeProjectId}
                    selectedPunchItemId={selectedPunchItemId}
                    selectedHandoverId={selectedHandoverId}
                    canUse={project.canWrite || project.canManage}
                    canManage={project.canManage}
                    isArchived={project.status === 'archived'}
                    onReload={onReload}
                  />
                </Suspense>
              ) : null
            }
          />
        </Suspense>
      ) : view === 'equipment' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectEquipmentPanel
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectName={project.name}
            projectStatus={project.status}
            projectCurrency={project.budgetCurrency ?? 'VND'}
            canManage={project.canManage}
            members={members}
            onOpenExpensesTab={() => handleViewChange('time')}
            advisorSlot={({
              projectId: activeProjectId,
              selectedCheckoutId,
              selectedAssetId,
              onReload,
            }) =>
              project.canWrite || project.canManage ? (
                <Suspense fallback={<ListSkeleton rows={2} />}>
                  <LazyProjectEquipmentAdvisorCard
                    slug={slug}
                    projectId={activeProjectId}
                    selectedCheckoutId={selectedCheckoutId}
                    selectedAssetId={selectedAssetId}
                    canUse={project.canWrite || project.canManage}
                    canManage={project.canManage}
                    isArchived={project.status === 'archived'}
                    onOpenTask={(taskId) => {
                      handleOpenProjectTaskById(taskId, { fallbackNavigate: false });
                    }}
                    onReload={onReload}
                  />
                </Suspense>
              ) : null
            }
          />
        </Suspense>
      ) : view === 'drawings' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectDrawingsPanel
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectName={project.name}
            projectStatus={project.status}
            canManage={project.canManage}
            onOpenPortalTab={() => handleViewChange('portal')}
            advisorSlot={({ projectId: activeProjectId, selectedDrawingId, onSelectDrawing }) =>
              project.canWrite || project.canManage ? (
                <Suspense fallback={<ListSkeleton rows={2} />}>
                  <LazyProjectDrawingsVyAdvisor
                    projectId={activeProjectId}
                    selectedDrawingId={selectedDrawingId}
                    canUse={project.canWrite || project.canManage}
                    isArchived={project.status === 'archived'}
                    onSelectDrawing={onSelectDrawing}
                  />
                </Suspense>
              ) : null
            }
          />
        </Suspense>
      ) : effectiveView === 'subcontracts' && project.canManage ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectSubcontractsPanel
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectName={project.name}
            projectStatus={project.status}
            projectCurrency={project.budgetCurrency}
            canManage={project.canManage}
            onOpenTimeTab={() => handleViewChange('time')}
            onOpenSiteLogsTab={() => handleViewChange('site_logs')}
            advisorSlot={({ projectId: activeProjectId, selectedSubcontract, onReload }) =>
              project.canManage ? (
                <Suspense fallback={<ListSkeleton rows={2} />}>
                  <LazyProjectSubcontractsAdvisor
                    projectId={activeProjectId}
                    selectedSubcontract={selectedSubcontract}
                    canManage={project.canManage}
                    isArchived={project.status === 'archived'}
                    onReload={onReload}
                  />
                </Suspense>
              ) : null
            }
          />
        </Suspense>
      ) : effectiveView === 'material-receipts' && project.canManage ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectMaterialReceiptsPanel
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectName={project.name}
            projectStatus={project.status}
            projectCurrency={project.budgetCurrency}
            canManage={project.canManage}
            onOpenTimeTab={() => handleViewChange('time')}
            onOpenSiteLogsTab={() => handleViewChange('site_logs')}
            advisorSlot={({
              projectId: activeProjectId,
              selectedReceiptId,
              selectedReceiptLabel,
              selectedReceiptLoading,
              selectedReceipt,
              onReload,
            }) =>
              project.canManage ? (
                <Suspense fallback={<ListSkeleton rows={2} />}>
                  <LazyProjectMaterialReceiptsAdvisor
                    projectId={activeProjectId}
                    selectedReceiptId={selectedReceiptId}
                    selectedReceiptLabel={selectedReceiptLabel}
                    selectedReceiptLoading={selectedReceiptLoading}
                    selectedReceipt={selectedReceipt}
                    canManage={project.canManage}
                    isArchived={project.status === 'archived'}
                    onReload={onReload}
                  />
                </Suspense>
              ) : null
            }
          />
        </Suspense>
      ) : view === 'automations' ? (
        <div className="mx-auto w-full max-w-5xl py-1" data-testid="project-automations-tab-panel">
          <Suspense fallback={<ListSkeleton rows={4} />}>
            <LazyProjectAutomationStudio
              key={project.id}
              orgSlug={slug}
              projectId={project.id}
              canManage={project.canManage && project.status !== 'archived'}
              canWrite={project.canWrite && project.status !== 'archived'}
              columns={board.columns ?? []}
              labels={board.labels ?? []}
              members={members}
              cycles={cyclesQuery.data?.cycles ?? []}
              customFields={board.customFields ?? []}
              milestones={board.milestones ?? []}
              enabled
              showSummaryHeader
            />
          </Suspense>
        </div>
      ) : view === 'triage' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectTriagePanel
            key={project.id}
            orgSlug={slug}
            projectId={project.id}
            initialNotifyPending={detailTriageNotifyPending}
            onOpenTask={(taskId) => handleOpenProjectTaskById(taskId, { fallbackNavigate: true })}
            onNotifyPendingChange={(next) => {
              setDetailTriageNotifyPending(next);
              if (
                typeof window !== 'undefined' &&
                typeof window.history?.replaceState === 'function' &&
                window.location?.href
              ) {
                try {
                  const url = new URL(window.location.href);
                  if (next) {
                    url.searchParams.set('notify', 'pending');
                  } else {
                    url.searchParams.delete('notify');
                  }
                  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
                } catch {
                  // Ignore invalid synthetic test URLs.
                }
              }
            }}
          />
        </Suspense>
      ) : view === 'analytics' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectDeliveryAnalyticsPanel
            key={project.id}
            slug={slug}
            projectId={project.id}
            projectStatus={project.status}
            projectVisibility={project.visibility}
            canWrite={project.canWrite}
            cycles={cyclesQuery.data?.cycles ?? []}
            selectedCycleId={validMetricsCycleId}
            onSelectCycleId={setSelectedMetricsCycleId}
          />
        </Suspense>
      ) : view === 'time' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectTimeTab
            slug={slug}
            projectId={project.id}
            project={{
              id: project.id,
              name: project.name,
              status: project.status,
              visibility: project.visibility,
              clientPartyId: project.clientPartyId ?? null,
              targetOn: project.targetOn ?? null,
            }}
            canWrite={project.canWrite}
            currentUserId={currentUserId}
            tasks={resolveTimeTabTasks({
              boardFiltered,
              boardTasks: board.tasks,
              unfilteredTasks: timeTasksQuery.data?.tasks,
            })}
            tasksError={boardFiltered && timeTasksQuery.error ? timeTasksQuery.error : undefined}
            onRetryTasks={() => void timeTasksQuery.refetch()}
            members={members}
            filters={timeFilters}
            onFiltersChange={setTimeFilters}
          />
        </Suspense>
      ) : view === 'calendar' ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyProjectCalendarView
          projectId={project.id}
          projectName={project.name}
          orgSlug={slug}
          tasksTruncated={board.truncated}
          tasks={tasks}
          milestones={board.milestones ?? []}
          seats={seats}
          displayPrefs={displayPrefs}
          canWrite={project.canWrite && project.status !== 'archived'}
          savingTaskId={savingTimelineTaskId}
          creatingTask={createTask.isPending}
          vyPanelOpen={calendarVyPanelOpen}
          onVyPanelOpenChange={setCalendarVyPanelOpen}
          hideVyTrigger={true}
          saveError={setTaskDates.error ?? createTask.error}
          onResetSaveError={() => {
            setTaskDates.reset();
            createTask.reset();
          }}
          onEditTask={(task) => {
            if (isOptimisticTaskPending(activeQueryClient, task.id)) return;
            setEditingTaskInitialSection(undefined);
            setEditingTask(task);
          }}
          onCreateTaskOnDate={(input, onSuccess) => {
            handleBoardCreateTask(
              {
                title: input.title,
                assigneePositionId: null,
                due: input.due,
                status: 'todo',
              },
              () => {
                onSuccess?.();
              },
            );
          }}
          onRescheduleTask={(input, onSuccess) => {
            if (isOptimisticTaskPending(activeQueryClient, input.taskId)) return;
            const originOrg = captureCurrentOrg();
            const originEpoch = getCacheEpoch(activeQueryClient);
            const originSlug = activeContextRef.current.slug;
            const capturedProjectId = project.id;
            setSavingTimelineTaskId(input.taskId);
            setTaskDates.reset();
            setTaskDates.mutate(
              {
                projectId: capturedProjectId,
                taskId: input.taskId,
                ...(input.startOn !== undefined ? { startOn: input.startOn } : {}),
                due: input.due,
                idempotencyKey: crypto.randomUUID(),
              },
              {
                onSuccess: () => {
                  if (
                    !isSameProjectOrgEpoch(activeQueryClient, { originOrg, originEpoch }) ||
                    activeContextRef.current.slug !== originSlug
                  ) {
                    return;
                  }
                  onSuccess?.();
                },
                onSettled: () => {
                  if (
                    !isSameProjectOrgEpoch(activeQueryClient, { originOrg, originEpoch }) ||
                    activeContextRef.current.slug !== originSlug
                  ) {
                    return;
                  }
                  setSavingTimelineTaskId((current) =>
                    current === input.taskId ? null : current,
                  );
                },
              },
            );
          }}
        />
        </Suspense>
      ) : view === 'timeline' ? (
        <>
          {timelineQuery.error && <ErrorText>{errorMessage(timelineQuery.error)}</ErrorText>}
          {timelineQuery.data ? (
            <Suspense fallback={<ListSkeleton rows={4} />}>
              <LazyProjectTimelineView
              slug={slug}
              timeline={timelineQuery.data}
              canWrite={timelineQuery.data.project.canWrite}
              showAssignee={displayPrefs.properties.assignee}
              savingTaskId={savingTimelineTaskId}
              saveError={setTaskDates.error}
              onResetSaveError={() => setTaskDates.reset()}
              onSetTaskDates={(input, onSuccess) => {
                if (isOptimisticTaskPending(activeQueryClient, input.taskId)) return;
                const originOrg = captureCurrentOrg();
                const originEpoch = getCacheEpoch(activeQueryClient);
                const originSlug = activeContextRef.current.slug;
                setSavingTimelineTaskId(input.taskId);
                setTaskDates.reset();
                setTaskDates.mutate(
                  {
                    projectId: project.id,
                    taskId: input.taskId,
                    startOn: input.startOn,
                    due: input.due,
                    idempotencyKey: crypto.randomUUID(),
                  },
                  {
                    onSuccess: () => {
                      if (
                        !isSameProjectOrgEpoch(activeQueryClient, { originOrg, originEpoch }) ||
                        activeContextRef.current.slug !== originSlug
                      ) {
                        return;
                      }
                      onSuccess?.();
                    },
                    onSettled: () => {
                      if (
                        !isSameProjectOrgEpoch(activeQueryClient, { originOrg, originEpoch }) ||
                        activeContextRef.current.slug !== originSlug
                      ) {
                        return;
                      }
                      setSavingTimelineTaskId((current) =>
                        current === input.taskId ? null : current,
                      );
                    },
                  },
                );
              }}
            />
            </Suspense>
          ) : timelineQuery.error ? null : (
            <ListSkeleton rows={4} />
          )}
        </>
      ) : (
        <>
          {board.truncated && (
            <p className="text-xs text-muted-foreground">{t('detail.truncated', { count: String(tasks.length) })}</p>
          )}

          {boardQuery.error && <ErrorText>{errorMessage(boardQuery.error)}</ErrorText>}
          {moveError !== null && <ErrorText>{errorMessage(moveError)}</ErrorText>}
          {createTask.error && <ErrorText>{errorMessage(createTask.error)}</ErrorText>}
          {removeTask.error && <ErrorText>{errorMessage(removeTask.error)}</ErrorText>}
          {Boolean(setTaskPoints.error) && <ErrorText>{errorMessage(setTaskPoints.error)}</ErrorText>}
          {Boolean(setTaskCycle.error) && <ErrorText>{errorMessage(setTaskCycle.error)}</ErrorText>}

          {view === 'table' ? (
            <Suspense fallback={<ListSkeleton rows={4} />}>
              <LazyProjectSpreadsheetView
              slug={slug}
              projectId={project.id}
              tasks={tasks}
              seats={seats}
              columns={board.columns}
              labels={board.labels ?? []}
              milestones={board.milestones ?? []}
              cycles={cyclesQuery.data?.cycles ?? []}
              customFields={board.customFields ?? []}
              displayPrefs={displayPrefs}
              hideTopBar={true}
              canEdit={project.canWrite && project.status !== 'archived'}
              includeCancelled={effectiveIncludeCancelled}
              creatingTask={createTask.isPending}
              cyclesEnabled={cyclesEnabled}
              pointsEnabled={pointsEnabled}
              selectedTaskIds={selectedTaskIds}
              activeTaskId={activeTaskId}
              visibleTaskIdsRef={visibleTaskIdsRef}
              onToggleTaskSelect={project.canWrite && project.status !== 'archived' ? handleToggleTaskSelect : undefined}
              onSelectAllTasks={
                project.canWrite && project.status !== 'archived'
                  ? (ids) => {
                      const selectable = ids.filter((taskId) => !isOptimisticTaskPending(activeQueryClient, taskId));
                      setSelectedTaskIds([...selectable]);
                      lastSelectedTaskIdRef.current = selectable.at(-1) ?? null;
                    }
                  : undefined
              }
              onSetTaskCycle={(taskId, cycleId) => {
                if (isOptimisticTaskPending(activeQueryClient, taskId)) return;
                setTaskCycle.mutate({
                  projectId: project.id,
                  taskId,
                  cycleId,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              onSetTaskPoints={(taskId, storyPoints) => {
                if (isOptimisticTaskPending(activeQueryClient, taskId)) return;
                setTaskPoints.mutate({
                  projectId: project.id,
                  taskId,
                  storyPoints,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              onMoveStatus={(taskId, nextStatus) => {
                if (isOptimisticTaskPending(activeQueryClient, taskId)) return;
                const capturedProjectId = project.id;
                enqueueBoardMutation(
                  (items) => optimisticMoveTask(items, taskId, nextStatus),
                  (orgClient, markCommitted) =>
                    commitBoardStatusMove(
                      orgClient,
                      { projectId: capturedProjectId, taskId, nextStatus },
                      markCommitted,
                    ),
                );
              }}
              onMoveColumn={(taskId: string, column: ProjectColumn) => {
                if (isOptimisticTaskPending(activeQueryClient, taskId)) return;
                const capturedProjectId = project.id;
                enqueueBoardMutation(
                  (items) => optimisticMoveColumn(items, taskId, column),
                  (orgClient, markCommitted) =>
                    commitBoardColumnMove(
                      orgClient,
                      { projectId: capturedProjectId, taskId, column },
                      markCommitted,
                    ),
                );
              }}
              onCreateTask={handleBoardCreateTask}
              onEditTask={(task) => {
                if (isOptimisticTaskPending(activeQueryClient, task.id)) return;
                setEditingTaskInitialSection(undefined);
                setEditingTask(task);
              }}
            />
            </Suspense>
          ) : (
          <ProjectBoardView
            slug={slug}
            projectId={project.id}
            view={view}
            tasks={tasks}
            seats={seats}
            columns={board.columns}
            labels={board.labels ?? []}
            milestones={board.milestones ?? []}
            issueTemplates={board.issueTemplates ?? []}
            customFields={board.customFields ?? []}
            displayPrefs={displayPrefs}
            isFiltered={boardFiltered}
            onOpenAddTask={
              project.canWrite && project.status !== 'archived' ? () => setQuickAddOpen(true) : undefined
            }
            onOpenVyPropose={
              project.canWrite && project.status !== 'archived' ? () => openProposeSource(null) : undefined
            }
            onOpenFromTemplate={
              project.canWrite && project.status !== 'archived'
                ? () => {
                    if ((board.issueTemplates?.length ?? 0) > 0) setCreateFromTemplateOpen(true);
                    else setIssueTemplatesOpen(true);
                  }
                : undefined
            }
            onShowEmptyCols={() => displayPrefsActions.setShowEmptyCols(true)}
            canEdit={project.canWrite && project.status !== 'archived'}
            includeCancelled={effectiveIncludeCancelled}
            creatingTask={createTask.isPending}
            customSortActive={sort !== null || sortByCustomFieldId !== ''}
            cyclesEnabled={cyclesEnabled}
            pointsEnabled={pointsEnabled}
            githubEnabled={githubEnabled}
            cycleNamesById={new Map((cyclesQuery.data?.cycles ?? []).map((c) => [c.id, `#${c.number} ${c.name}`]))}
            selectedTaskIds={selectedTaskIds}
            activeTaskId={activeTaskId}
            visibleTaskIdsRef={visibleTaskIdsRef}
            columnMoveRequest={columnMoveRequest}
            onColumnMoveHandled={() => setColumnMoveRequest(null)}
            onToggleTaskSelect={
              project.canWrite && project.status !== 'archived' ? handleToggleTaskSelect : undefined
            }
            onSetTaskPoints={(taskId, storyPoints) => {
              if (isOptimisticTaskPending(activeQueryClient, taskId)) return;
              setTaskPoints.mutate({
                projectId: project.id,
                taskId,
                storyPoints,
                idempotencyKey: crypto.randomUUID(),
              });
            }}
            onMoveStatus={(taskId, nextStatus, placement) => {
              if (
                isOptimisticTaskPending(activeQueryClient, taskId) ||
                (placement?.anchorId !== undefined && isOptimisticTaskPending(activeQueryClient, placement.anchorId))
              ) {
                return;
              }
              const capturedProjectId = project.id;
              enqueueBoardMutation(
                (items) => optimisticMoveTask(items, taskId, nextStatus, placement),
                (orgClient, markCommitted) =>
                  commitBoardStatusMove(
                    orgClient,
                    { projectId: capturedProjectId, taskId, nextStatus, placement },
                    markCommitted,
                  ),
              );
            }}
            onMoveColumn={(taskId: string, column: ProjectColumn, placement?: TaskPlacement) => {
              if (
                isOptimisticTaskPending(activeQueryClient, taskId) ||
                (placement?.anchorId !== undefined && isOptimisticTaskPending(activeQueryClient, placement.anchorId))
              ) {
                return;
              }
              const capturedProjectId = project.id;
              enqueueBoardMutation(
                (items) => optimisticMoveColumn(items, taskId, column, placement),
                (orgClient, markCommitted) =>
                  commitBoardColumnMove(
                    orgClient,
                    { projectId: capturedProjectId, taskId, column, placement },
                    markCommitted,
                  ),
              );
            }}
            onReorderTask={(taskId: string, placement: TaskPlacement) => {
              if (
                isOptimisticTaskPending(activeQueryClient, taskId) ||
                isOptimisticTaskPending(activeQueryClient, placement.anchorId)
              ) {
                return;
              }
              const capturedProjectId = project.id;
              enqueueBoardMutation(
                (items) => optimisticReorderTask(items, taskId, placement),
                async (orgClient, markCommitted) => {
                  await orgClient.reorderTask({
                    projectId: capturedProjectId,
                    taskId,
                    place: placement.place,
                    anchorId: placement.anchorId,
                    idempotencyKey: crypto.randomUUID(),
                  });
                  markCommitted();
                },
              );
            }}
            onUpdateTaskGroupFields={
              project.canWrite && project.status !== 'archived' ? handleUpdateTaskGroupFields : undefined
            }
            onCreateTask={handleBoardCreateTask}
            onQuickVyTask={
              project.canWrite && project.status !== 'archived'
                ? (task) => {
                    if (isOptimisticTaskPending(activeQueryClient, task.id)) return;
                    setEditingTaskInitialSection('vy');
                    setEditingTask(task);
                  }
                : undefined
            }
            onEditTask={(task) => {
              if (isOptimisticTaskPending(activeQueryClient, task.id)) return;
              setEditingTaskInitialSection(undefined);
              setEditingTask(task);
            }}
            onRemoveTask={(taskId) => {
              if (isOptimisticTaskPending(activeQueryClient, taskId)) return;
              removeTask.mutate({
                projectId: project.id,
                taskId,
                idempotencyKey: crypto.randomUUID(),
              });
            }}
          />
          )}
          {project.canWrite && (
            <ProjectBulkActionBar
              slug={slug}
              projectId={project.id}
              selectedTaskIds={selectedTaskIds}
              columns={board.columns ?? []}
              seats={seats}
              milestones={board.milestones ?? []}
              cycles={cyclesQuery.data?.cycles ?? []}
              labels={board.labels ?? []}
              customFields={board.customFields ?? []}
              cyclesEnabled={cyclesEnabled}
              projectArchived={project.status === 'archived'}
              onClearSelection={() => {
                setSelectedTaskIds([]);
                lastSelectedTaskIdRef.current = null;
              }}
            />
          )}
        </>
      )}
      </div>

      </div>

      <Sheet open={infoDrawerOpen} onOpenChange={setInfoDrawerOpen}>
        <SheetContent
          side="right"
          showCloseButton={false}
          closeLabel={tc('close')}
          data-testid="project-info-drawer"
          className="w-full sm:max-w-md"
        >
          <SheetHeader className="relative">
            <SheetTitle>{t('inspector.title')}</SheetTitle>
            <SheetDescription>{t('inspector.description')}</SheetDescription>
            <SheetClose
              aria-label={tc('close')}
              data-testid="project-info-drawer-close"
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={tc('close')}
                  className="absolute top-3 right-3 min-h-11 min-w-11 md:min-h-8 md:min-w-8"
                />
              }
            >
              <NavIcon name="close" className="size-4" />
            </SheetClose>
          </SheetHeader>
          <SheetBody className="space-y-5">
            <section className="space-y-2.5" aria-labelledby="project-inspector-overview-heading">
              <div className="flex items-center justify-between gap-2">
                <h3
                  id="project-inspector-overview-heading"
                  className="text-xs font-semibold text-muted-foreground"
                >
                  {t('inspector.overviewHeading')}
                </h3>
                <div className="flex items-center gap-1.5">
                  <Badge variant={projectStatusVariant(project.status)} className="h-5 px-1.5 text-xs">
                    {t(`status.${project.status}`)}
                  </Badge>
                  {project.visibility === 'private' && (
                    <Badge variant="secondary" className="h-5 gap-1 px-1.5 text-xs">
                      <VisibilityIcon shared={false} className="size-3" />
                      {t('visibility.privateBadge')}
                    </Badge>
                  )}
                </div>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {project.description?.trim() ? project.description : t('inspector.noDescription')}
              </p>
              <div className="space-y-1.5 rounded-lg border border-border bg-muted/25 p-3">
                <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                  <span className="font-medium text-foreground">
                    {t('detail.progressLabel', {
                      done: String(doneCount),
                      total: String(totalTaskCount),
                      pct: String(pct),
                    })}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                  <div
                    className={`h-full rounded-full transition-all ${pct === 100 && totalTaskCount > 0 ? 'bg-success' : 'bg-primary'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <p className="text-xs tabular-nums text-muted-foreground" data-testid="project-detail-members-pill">
                  {t('card.membersCount', { count: String(projectMemberCount) })} ·{' '}
                  {project.ownerName ? t('card.owner', { name: project.ownerName }) : t('card.noOwner')}
                </p>
              </div>
            </section>

            <section className="space-y-2" aria-labelledby="project-inspector-budget-heading">
              <h3
                id="project-inspector-budget-heading"
                className="text-xs font-semibold text-muted-foreground"
              >
                {t('inspector.budgetHeading')}
              </h3>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3">
                {project.budgetSummary?.hasBudget ? (
                  <ProjectBudgetPill
                    summary={project.budgetSummary}
                    onClick={() => {
                      setInfoDrawerOpen(false);
                      handleViewChange('time');
                    }}
                  />
                ) : (
                  <span className="text-xs text-muted-foreground">{t('inspector.budgetUnsetHint')}</span>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 text-xs md:min-h-7"
                  data-testid="project-inspector-open-time-btn"
                  onClick={() => {
                    setInfoDrawerOpen(false);
                    handleViewChange('time');
                  }}
                >
                  <ProjectIcon name="clock" className="size-3.5" />
                  <span>{t('inspector.budgetOpenTimeBtn')}</span>
                </Button>
              </div>
            </section>

            {project.hrAlignment && (
              <section className="space-y-2" aria-labelledby="project-inspector-company-okr-heading">
                <h3
                  id="project-inspector-company-okr-heading"
                  className="text-xs font-semibold text-muted-foreground"
                >
                  {t('inspector.companyOkrHeading')}
                </h3>
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3"
                  data-testid="project-inspector-hr-okr"
                >
                  <ProjectHrOkrBadge
                    alignment={project.hrAlignment}
                    testId="project-inspector-hr-okr-badge"
                  />
                  {project.canManage && project.status !== 'archived' && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 text-xs md:min-h-7"
                      data-testid="project-inspector-edit-okr-btn"
                      onClick={() => {
                        setInfoDrawerOpen(false);
                        setSettingsOpen(true);
                      }}
                    >
                      <span>{t('inspector.companyOkrEditBtn')}</span>
                    </Button>
                  )}
                </div>
              </section>
            )}

            {board.goalsEnabled === true && (
              <section className="space-y-2" aria-labelledby="project-inspector-goals-heading">
                <h3
                  id="project-inspector-goals-heading"
                  className="text-xs font-semibold text-muted-foreground"
                >
                  {t('inspector.goalsHeading')}
                </h3>
                <ProjectHeaderGoalAlignment
                  projectId={project.id}
                  alignedGoals={project.goals ?? []}
                  goalsEnabled={true}
                  canManage={project.canManage && project.status !== 'archived'}
                />
              </section>
            )}

            <ProjectMeetingsCard
              projectId={project.id}
              projectName={project.name}
              showEmptyActions={project.status !== 'archived'}
              onExtractTasksFromMeeting={
                project.canWrite && project.status !== 'archived'
                  ? (meetingId, meetingTitle) => {
                      setInfoDrawerOpen(false);
                      openProposeSource({
                        tab: 'meeting',
                        sourceId: meetingId,
                        ...(meetingTitle ? { sourceTitle: meetingTitle } : {}),
                      });
                    }
                  : undefined
              }
            />

            {Boolean(project.crmQuoteId) && (
              <Suspense fallback={null}>
                <LazyProjectCrmKickoffVyCard
                  projectId={project.id}
                  crmQuoteId={project.crmQuoteId!}
                  slug={slug}
                  canWrite={project.canWrite && project.status !== 'archived'}
                />
              </Suspense>
            )}

            {githubEnabled && (
              <section className="space-y-2" aria-labelledby="project-inspector-links-heading">
                <h3
                  id="project-inspector-links-heading"
                  className="text-xs font-semibold text-muted-foreground"
                >
                  {t('inspector.linksHeading')}
                </h3>
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3">
                  {canConfigureGithub ? (
                    <button
                      type="button"
                      onClick={() => {
                        setInfoDrawerOpen(false);
                        setGithubOpen(true);
                      }}
                      className="inline-flex min-h-11 items-center gap-1 rounded-full border border-border px-2.5 text-xs font-medium text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
                      data-testid="project-github-active-pill"
                    >
                      <ProjectIcon name="link" className="size-3" />
                      <span>{project.taskKeyPrefix ?? t('github.detailActivePill')}</span>
                    </button>
                  ) : (
                    <Badge variant="outline" className="h-6 gap-1 px-2 text-xs" data-testid="project-github-active-pill">
                      <ProjectIcon name="link" className="size-3" />
                      <span>{project.taskKeyPrefix ?? t('github.detailActivePill')}</span>
                    </Badge>
                  )}
                </div>
              </section>
            )}
          </SheetBody>
        </SheetContent>
      </Sheet>

      {customizeNavOpen && (
        <Suspense fallback={null}>
          <LazyProjectNavCustomizeDialog open={customizeNavOpen} onOpenChange={setCustomizeNavOpen} />
        </Suspense>
      )}

      <Dialog
        open={quickAddOpen}
        onOpenChange={(next) => {
          setQuickAddOpen(next);
          if (!next) {
            setQuickAddCustomFields({});
            setQuickAddCustomFieldErrors({});
          }
        }}
      >
        <DialogContent
          className="max-h-[90vh] overflow-y-auto sm:max-w-md"
          closeLabel={tc('close')}
          data-testid="project-header-add-task-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('detail.addTaskDialogTitle')}</DialogTitle>
            <DialogDescription>{t('detail.addTaskDialogDesc')}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = quickAddTitle.trim();
              if (!trimmed || createTask.isPending) return;
              const activeFields = (board.customFields ?? []).filter((f) => f.archivedAt === null);
              const collected = collectCreateCustomFieldsPayload(activeFields, quickAddCustomFields);
              if (collected.hasError) {
                setQuickAddCustomFieldErrors(collected.errors);
                return;
              }
              setQuickAddCustomFieldErrors({});
              handleBoardCreateTask(
                {
                  title: trimmed,
                  assigneePositionId: quickAddSeatId ? quickAddSeatId : null,
                  ...(quickAddDue ? { due: quickAddDue } : {}),
                  ...(quickAddPriority !== 'none' ? { priority: quickAddPriority } : {}),
                  ...(collected.items.length > 0 ? { customFields: collected.items } : {}),
                },
                () => {
                  setQuickAddTitle('');
                  setQuickAddSeatId('');
                  setQuickAddDue('');
                  setQuickAddPriority('none');
                  setQuickAddCustomFields({});
                  setQuickAddCustomFieldErrors({});
                  setQuickAddOpen(false);
                },
              );
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="project-header-quick-task-title">{t('detail.addTaskTitleLabel')}</Label>
              <Input
                id="project-header-quick-task-title"
                value={quickAddTitle}
                onChange={(e) => setQuickAddTitle(e.target.value)}
                placeholder={t('detail.addTaskTitlePlaceholder')}
                required
                autoFocus
                data-testid="project-header-add-task-title"
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="project-header-quick-task-seat">{t('detail.positionFilter')}</Label>
                <NativeSelect
                  id="project-header-quick-task-seat"
                  value={quickAddSeatId}
                  onChange={(e) => setQuickAddSeatId(e.target.value)}
                  className="w-full"
                >
                  <NativeSelectOption value="">{t('detail.unassignedSeat')}</NativeSelectOption>
                  {seats.map((seat) => (
                    <NativeSelectOption key={seat.id} value={seat.id}>
                      {seatOptionLabel(seat, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix'))}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="project-header-quick-task-priority">{t('softwareMeta.priorityLabel')}</Label>
                <NativeSelect
                  id="project-header-quick-task-priority"
                  value={quickAddPriority}
                  onChange={(e) => setQuickAddPriority(e.target.value as ProjectTaskPriority)}
                  className="w-full"
                >
                  {PROJECT_TASK_PRIORITIES.map((priority) => (
                    <NativeSelectOption key={priority} value={priority}>
                      {t(`softwareMeta.priorities.${priority}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="project-header-quick-task-due">{t('detail.addTaskDueLabel')}</Label>
              <Input
                id="project-header-quick-task-due"
                type="date"
                value={quickAddDue}
                onChange={(e) => setQuickAddDue(e.target.value)}
              />
            </div>
            {(board.customFields ?? []).some((f) => f.archivedAt === null) && (
              <div
                className="space-y-2.5 rounded-lg border border-border bg-muted/15 p-3"
                data-testid="quick-add-task-custom-fields"
              >
                <p className="text-xs font-semibold text-foreground">{t('customFields.taskSectionHeading')}</p>
                <div className="space-y-2.5">
                  {(board.customFields ?? [])
                    .filter((f) => f.archivedAt === null)
                    .map((cf) => (
                      <ProjectCustomFieldTypedControl
                        key={cf.id}
                        idPrefix="quick-add"
                        field={cf}
                        draft={quickAddCustomFields[cf.id] ?? emptyCustomFieldInputDraft()}
                        disabled={createTask.isPending}
                        errorKind={quickAddCustomFieldErrors[cf.id] ?? null}
                        onChange={(nextDraft) => {
                          setQuickAddCustomFields((prev) => ({ ...prev, [cf.id]: nextDraft }));
                          setQuickAddCustomFieldErrors((prev) => ({ ...prev, [cf.id]: null }));
                        }}
                      />
                    ))}
                </div>
              </div>
            )}
            {createTask.error && <ErrorText>{errorMessage(createTask.error)}</ErrorText>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setQuickAddOpen(false)} className="max-md:min-h-11">
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                loading={createTask.isPending}
                disabled={!quickAddTitle.trim()}
                data-testid="project-header-add-task-submit"
                className="max-md:min-h-11"
              >
                {t('detail.addTaskButton')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AttachTaskDialog
        open={attachOpen}
        onOpenChange={setAttachOpen}
        projectId={project.id}
        disabled={!project.canWrite}
      />
      {proposeSourceOpen && (
        <Suspense fallback={null}>
          <LazyProjectTasksFromSourceDialog
            open={proposeSourceOpen}
            onOpenChange={(next) => {
              setProposeSourceOpen(next);
              if (!next) setProposeSourceTarget(null);
            }}
            slug={slug}
            projectId={project.id}
            projectName={project.name}
            disabled={!project.canWrite}
            initialTab={proposeSourceTarget?.tab}
            initialSourceId={proposeSourceTarget?.sourceId}
            initialSourceTitle={proposeSourceTarget?.sourceTitle}
          />
        </Suspense>
      )}
      <EditProjectTaskDialog
        slug={slug}
        projectId={project.id}
        canWrite={project.canWrite}
        task={
          editingTask
            ? (board.tasks.find((item) => item.id === editingTask.id) ??
               timeTasksQuery.data?.tasks.find((item) => item.id === editingTask.id) ??
               editingTask)
            : null
        }
        projectTasks={boardFiltered ? undefined : board.tasks}
        seats={seats}
        cyclesEnabled={cyclesEnabled}
        pointsEnabled={pointsEnabled}
        githubEnabled={githubEnabled}
        cycles={cyclesQuery.data?.cycles ?? []}
        labels={board.labels ?? []}
        milestones={board.milestones ?? []}
        customFields={board.customFields ?? []}
        goalsEnabled={board.goalsEnabled === true}
        projectGoals={project.goals ?? []}
        initialSection={editingTaskInitialSection}
        open={editingTask !== null}
        onOpenChange={(next) => {
          if (!next) {
            setEditingTask(null);
            setEditingTaskInitialSection(undefined);
          }
        }}
      />
      {shortcutsOpen && (
        <Suspense fallback={null}>
          <LazyProjectShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
        </Suspense>
      )}
      {saveTemplateOpen && (
        <Suspense fallback={null}>
          <LazyProjectTemplateDialog
            mode="save"
            open={saveTemplateOpen}
            onOpenChange={setSaveTemplateOpen}
            projectId={project.id}
            initialName={project.name}
            initialDescription={project.description}
          />
        </Suspense>
      )}
      {importOpen && (
        <Suspense fallback={null}>
          <LazyProjectImportDialog
            open={importOpen}
            onOpenChange={setImportOpen}
            mode="existing"
            targetProjectId={project.id}
            targetProjectName={project.name}
          />
        </Suspense>
      )}
      <ProjectSettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        orgSlug={slug}
        project={project}
        members={members}
        canConfigureGithub={canConfigureGithub}
        onOpenGithubSettings={() => {
          setSettingsOpen(false);
          setGithubOpen(true);
        }}
        onOpenCustomFields={() => {
          setSettingsOpen(false);
          setCustomFieldsOpen(true);
        }}
        onOpenAutomations={() => {
          setSettingsOpen(false);
          setAutomationsOpen(true);
        }}
      />
      <ProjectCustomFieldsDialog
        open={customFieldsOpen}
        onOpenChange={setCustomFieldsOpen}
        projectId={project.id}
        canManage={project.canManage && project.status !== 'archived'}
      />
      {automationsOpen && (
        <Suspense fallback={null}>
          <LazyProjectAutomationsDialog
            open={automationsOpen}
            onOpenChange={setAutomationsOpen}
            orgSlug={slug}
            projectId={project.id}
            canManage={project.canManage && project.status !== 'archived'}
            canWrite={project.canWrite && project.status !== 'archived'}
            columns={board.columns ?? []}
            labels={board.labels ?? []}
            members={members.map((m) => ({ ...m, hasPosition: seats.some((seat) => seat.holder?.type === 'user' && seat.holder.userId === m.userId) }))}
            cycles={cyclesQuery.data?.cycles ?? []}
            customFields={board.customFields ?? []}
            milestones={board.milestones ?? []}
          />
        </Suspense>
      )}
      {githubOpen && (
        <Suspense fallback={null}>
          <LazyProjectGithubSettingsDialog
            open={githubOpen}
            onOpenChange={setGithubOpen}
            orgSlug={slug}
            project={project}
            columns={board.columns ?? []}
          />
        </Suspense>
      )}
      {columnsOpen && (
        <Suspense fallback={null}>
          <LazyProjectColumnsDialog
            open={columnsOpen}
            onOpenChange={setColumnsOpen}
            projectId={project.id}
            columns={board.columns ?? []}
            canManage={project.canManage && project.status !== 'archived'}
          />
        </Suspense>
      )}
      {labelsOpen && (
        <Suspense fallback={null}>
          <LazyProjectLabelsDialog
            open={labelsOpen}
            onOpenChange={setLabelsOpen}
            projectId={project.id}
            labels={board.labels ?? []}
            canWrite={project.canWrite && project.status !== 'archived'}
          />
        </Suspense>
      )}
      <ProjectMilestonesDialog
        open={milestonesOpen}
        onOpenChange={setMilestonesOpen}
        projectId={project.id}
        projectName={project.name}
        projectStatus={project.status}
        projectVisibility={project.visibility}
        clientPartyId={project.clientPartyId ?? null}
        completedTasks={completedTasks}
        slug={slug}
        projectCurrency={project.budgetCurrency}
        activeMilestones={board.milestones ?? []}
        canManage={project.canManage && project.status !== 'archived'}
        canViewFinancials={project.canManage}
        goalsEnabled={board.goalsEnabled === true}
        selectedMilestoneId={milestoneFilter}
        onFilterMilestone={(nextMilestoneId) => {
          setMilestoneFilter(nextMilestoneId);
          if (nextMilestoneId) setMilestonesOpen(false);
        }}
      />
      {issueTemplatesOpen && (
        <Suspense fallback={null}>
          <LazyProjectIssueTemplatesDialog
            open={issueTemplatesOpen}
            onOpenChange={setIssueTemplatesOpen}
            projectId={project.id}
            templates={board.issueTemplates ?? []}
            labels={board.labels ?? []}
            canManage={project.canManage && project.status !== 'archived'}
          />
        </Suspense>
      )}
      {playbooksOpen && (
        <Suspense fallback={null}>
          <LazyProjectPlaybooksPanel
            open={playbooksOpen}
            onOpenChange={setPlaybooksOpen}
            slug={slug}
            projectId={project.id}
            projectName={project.name}
            projectArchived={project.status === 'archived'}
            canManageProject={project.canManage && project.status !== 'archived'}
          />
        </Suspense>
      )}
      {handoverPackOpen && (
        <Suspense fallback={null}>
          <LazyProjectHandoverPackDrawer
            open={handoverPackOpen}
            onOpenChange={setHandoverPackOpen}
            slug={slug}
            project={{
              id: project.id,
              name: project.name,
              status: project.status,
              visibility: project.visibility,
              canWrite: project.canWrite,
              canManage: project.canManage,
            }}
          />
        </Suspense>
      )}
      {createFromTemplateOpen && (
        <Suspense fallback={null}>
          <LazyCreateProjectTaskWithTemplateDialog
            slug={slug}
            projectId={project.id}
            open={createFromTemplateOpen}
            onOpenChange={setCreateFromTemplateOpen}
            templates={board.issueTemplates ?? []}
            seats={seats}
            labels={board.labels ?? []}
            milestones={board.milestones ?? []}
            customFields={board.customFields ?? []}
            creating={createTask.isPending}
            error={createTask.error}
            onCreate={handleBoardCreateTask}
          />
        </Suspense>
      )}
    </div>
  );
}
