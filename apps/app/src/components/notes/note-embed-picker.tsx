// SPDX-License-Identifier: AGPL-3.0-only
// Searchable Task & Project embed picker dialog triggered by /task, /project, or the editor insert button (#9090, Refs #9087).
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { PROJECT_TASK_MAP_LIMIT } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc } from '../../lib/api.ts';
import { isModuleOff } from '../../lib/errors.ts';
import { foldSearchText } from '../../lib/note-editor-commands.ts';
import {
  projectStatusVariant,
  projectsInstalled,
  taskProjectMap,
  taskStatusVariant,
} from '../../lib/projects.ts';
import { taskTitleText } from '../../lib/task-title.ts';
import { ErrorText } from '../ui.tsx';

export type NoteEmbedPickerTab = 'task' | 'project';

export interface NoteEmbedPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: NoteEmbedPickerTab | undefined;
  projectsEnabled?: boolean | undefined;
  onPick: (embedType: NoteEmbedPickerTab, id: string) => void;
}

const MAX_PICKER_RESULTS = 40;

export function NoteEmbedPickerDialog({
  open,
  onOpenChange,
  initialTab = 'task',
  projectsEnabled,
  onPick,
}: NoteEmbedPickerDialogProps) {
  const t = useTranslations('notes.embeds');
  const tCommon = useTranslations('common');
  const tTasks = useTranslations('tasks');
  const tProjects = useTranslations('projects');
  const searchId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);

  const hasProjects = projectsEnabled ?? projectsInstalled();
  const resolvedInitialTab: NoteEmbedPickerTab =
    initialTab === 'project' && hasProjects ? 'project' : 'task';

  const [tab, setTab] = useState<NoteEmbedPickerTab>(resolvedInitialTab);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const prevOpenRef = useRef(open);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open && !wasOpen) {
      setTab(initialTab === 'project' && hasProjects ? 'project' : 'task');
      setQuery('');
      setActiveIndex(0);
    }
  }, [open, initialTab, hasProjects]);

  const effectiveTab: NoteEmbedPickerTab = hasProjects ? tab : 'task';

  const tasksQuery = useQuery({
    ...orpc.tasks.list.queryOptions({ input: {} }),
    enabled: open && effectiveTab === 'task',
    retry: false,
  });

  const taskIds = useMemo(
    () => (tasksQuery.data ?? []).slice(0, PROJECT_TASK_MAP_LIMIT).map((item) => item.id),
    [tasksQuery.data],
  );

  const taskProjectsQuery = useQuery({
    ...orpc.projects.taskProjects.queryOptions({ input: { taskIds } }),
    enabled: open && effectiveTab === 'task' && hasProjects && taskIds.length > 0,
    retry: false,
  });

  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: {} }),
    enabled: open && effectiveTab === 'project' && hasProjects,
    retry: false,
  });

  const projectByTask = useMemo(() => {
    if (!hasProjects || isModuleOff(taskProjectsQuery.error)) {
      return new Map<string, { id: string; name: string }>();
    }
    return taskProjectMap(taskProjectsQuery.data ?? []);
  }, [hasProjects, taskProjectsQuery.error, taskProjectsQuery.data]);

  const foldedQuery = foldSearchText(query);

  const filteredTasks = useMemo(() => {
    const rows = tasksQuery.data ?? [];
    if (foldedQuery === '') return rows.slice(0, MAX_PICKER_RESULTS);
    return rows
      .filter((item) => {
        const title = foldSearchText(taskTitleText(item));
        if (title.includes(foldedQuery)) return true;
        const proj = projectByTask.get(item.id);
        return proj ? foldSearchText(proj.name).includes(foldedQuery) : false;
      })
      .slice(0, MAX_PICKER_RESULTS);
  }, [tasksQuery.data, foldedQuery, projectByTask]);

  const filteredProjects = useMemo(() => {
    const rows = projectsQuery.data?.projects ?? [];
    if (foldedQuery === '') return rows.slice(0, MAX_PICKER_RESULTS);
    return rows
      .filter((item) => {
        if (foldSearchText(item.name).includes(foldedQuery)) return true;
        return item.ownerName ? foldSearchText(item.ownerName).includes(foldedQuery) : false;
      })
      .slice(0, MAX_PICKER_RESULTS);
  }, [projectsQuery.data?.projects, foldedQuery]);

  const itemCount = effectiveTab === 'task' ? filteredTasks.length : filteredProjects.length;
  const safeIndex = itemCount === 0 ? 0 : Math.min(activeIndex, itemCount - 1);

  const pickAt = (idx: number) => {
    if (effectiveTab === 'task') {
      const chosen = filteredTasks[idx];
      if (!chosen) return;
      onPick('task', chosen.id);
      onOpenChange(false);
    } else {
      const chosen = filteredProjects[idx];
      if (!chosen) return;
      onPick('project', chosen.id);
      onOpenChange(false);
    }
  };

  const loading = effectiveTab === 'task' ? tasksQuery.isPending : projectsQuery.isPending;
  const loadError = effectiveTab === 'task' ? tasksQuery.error : projectsQuery.error;
  const hasData = effectiveTab === 'task' ? tasksQuery.data !== undefined : projectsQuery.data !== undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tCommon('close')}
        initialFocus={searchInputRef}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        data-testid="note-embed-picker-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('pickerTitle')}</DialogTitle>
          <DialogDescription>{t('pickerDescription')}</DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-3">
          {hasProjects && (
            <SegmentedControl<NoteEmbedPickerTab>
              size="sm"
              value={effectiveTab}
              onValueChange={(next) => {
                setTab(next);
                setActiveIndex(0);
              }}
              aria-label={t('pickerTitle')}
              data-testid="note-embed-picker-tabs"
            >
              <SegmentedControlItem value="task" data-testid="note-embed-picker-tab-task">
                <ProjectIcon name="checklist" className="size-3.5" />
                <span>{t('tabTasks')}</span>
              </SegmentedControlItem>
              <SegmentedControlItem value="project" data-testid="note-embed-picker-tab-project">
                <ProjectIcon name="board" className="size-3.5" />
                <span>{t('tabProjects')}</span>
              </SegmentedControlItem>
            </SegmentedControl>
          )}

          <div className="space-y-1">
            <Label htmlFor={searchId} className="sr-only">
              {effectiveTab === 'task' ? t('searchTasksLabel') : t('searchProjectsLabel')}
            </Label>
            <Input
              ref={searchInputRef}
              id={searchId}
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || itemCount === 0) return;
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActiveIndex((safeIndex + 1) % itemCount);
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActiveIndex((safeIndex - 1 + itemCount) % itemCount);
                } else if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  pickAt(safeIndex);
                }
              }}
              placeholder={
                effectiveTab === 'task' ? t('searchTasksPlaceholder') : t('searchProjectsPlaceholder')
              }
              className="min-h-11 md:min-h-9"
              data-testid="note-embed-picker-search"
            />
          </div>

          {loadError ? <ErrorText>{errorMessage(loadError)}</ErrorText> : null}

          {loadError && !hasData ? null : loading && !hasData ? (
            <div role="status" aria-label={t('loading')} className="space-y-2 py-1">
              <Skeleton className="h-11 w-full rounded-md" />
              <Skeleton className="h-11 w-full rounded-md" />
              <Skeleton className="h-11 w-full rounded-md" />
            </div>
          ) : itemCount === 0 ? (
            <p
              role="status"
              data-testid="note-embed-picker-empty"
              className="rounded-md border border-border bg-muted/30 px-3 py-4 text-center text-xs text-muted-foreground"
            >
              {effectiveTab === 'task' ? t('emptyTasks') : t('emptyProjects')}
            </p>
          ) : (
            <ul
              className="max-h-72 space-y-1 overflow-y-auto pr-0.5"
              aria-label={effectiveTab === 'task' ? t('tabTasks') : t('tabProjects')}
              data-testid="note-embed-picker-list"
            >
              {effectiveTab === 'task'
                ? filteredTasks.map((item, idx) => {
                    const project = projectByTask.get(item.id);
                    const selected = idx === safeIndex;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => pickAt(idx)}
                          data-testid={`note-embed-picker-item-${item.id}`}
                          className={cn(
                            'flex min-h-11 w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                            selected
                              ? 'border-border bg-muted font-medium text-foreground'
                              : 'border-transparent text-foreground hover:bg-muted/50',
                          )}
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="truncate font-medium">{taskTitleText(item)}</span>
                            {project && (
                              <Badge variant="outline" className="max-w-36 shrink-0">
                                <span className="truncate">{project.name}</span>
                              </Badge>
                            )}
                          </span>
                          <Badge variant={taskStatusVariant(item.status)} className="shrink-0">
                            {tTasks(`status.${item.status}`)}
                          </Badge>
                        </button>
                      </li>
                    );
                  })
                : filteredProjects.map((item, idx) => {
                    const selected = idx === safeIndex;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => pickAt(idx)}
                          data-testid={`note-embed-picker-item-${item.id}`}
                          className={cn(
                            'flex min-h-11 w-full items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                            selected
                              ? 'border-border bg-muted font-medium text-foreground'
                              : 'border-transparent text-foreground hover:bg-muted/50',
                          )}
                        >
                          <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
                          <Badge variant={projectStatusVariant(item.status)} className="shrink-0">
                            {tProjects(`status.${item.status}`)}
                          </Badge>
                        </button>
                      </li>
                    );
                  })}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
