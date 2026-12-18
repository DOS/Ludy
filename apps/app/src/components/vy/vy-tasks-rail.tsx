// SPDX-License-Identifier: AGPL-3.0-only
import { flushSync } from 'react-dom';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';

export type TaskStatus = 'all' | 'needsInput' | 'inProgress' | 'readyForReview' | 'suggested' | 'tracking';

export interface TaskItem {
  id: string;
  title: string;
  status: TaskStatus;
  timestamp: string;
  sourceRecords: { id: string; name: string; type: string }[];
  planSteps: string[];
  // An in-app path the task opens instead of the task detail (Ly's HR watches, #9729).
  href?: string;
  // The coworker who prepared the item, shown under its title.
  owner?: string;
}

interface VyTasksRailProps {
  filter: TaskStatus;
  onFilterChange: (status: TaskStatus) => void;
  tasks: TaskItem[];
  onSelectTask: (task: TaskItem) => void;
}

export function VyTasksRail({ filter, onFilterChange, tasks, onSelectTask }: VyTasksRailProps) {
  const t = useTranslations('vyWorkspace.tasksRail');
  
  const statuses: TaskStatus[] = ['all', 'needsInput', 'inProgress', 'readyForReview', 'suggested', 'tracking'];

  return (
    <div className="flex flex-col lg:h-full max-h-[40vh] lg:max-h-none bg-muted/20 border-t lg:border-t-0 lg:border-l border-border w-full lg:w-80 shrink-0">
      <div className="p-4 border-b border-border flex items-center justify-between">
        <h2 className="font-semibold text-foreground">{t('title')}</h2>
      </div>
      
      <div className="p-4 border-b border-border">
        <NativeSelect 
          aria-label={t('title')}
          value={filter} 
          onChange={(e) => onFilterChange(e.target.value as TaskStatus)}
        >
          {statuses.map(s => (
              <NativeSelectOption key={s} value={s}>{t(`filters.${s}`)}</NativeSelectOption>
            ))}
        </NativeSelect>
      </div>

      <div className="flex-1 overflow-y-auto">
        {tasks.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            {t('empty')}
          </div>
        ) : (
          <div className="divide-y divide-border">
            {tasks.map(task => (
              <button
                key={task.id}
                type="button"
                onClick={() => {
                  if (typeof window !== 'undefined' && typeof document !== 'undefined' && 'startViewTransition' in document && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                    document.startViewTransition(() => {
                      flushSync(() => {
                        onSelectTask(task);
                      });
                    });
                  } else {
                    onSelectTask(task);
                  }
                }}
                data-testid={task.href ? 'vy-rail-hr-watch' : 'vy-rail-task'}
                className="w-full min-h-11 text-left p-4 hover:bg-muted/50 transition-all motion-reduce:transition-none duration-300 ease-out flex flex-col gap-2 group @container motion-safe:starting:opacity-0 motion-safe:starting:translate-y-2 opacity-100 translate-y-0"
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="text-sm font-medium text-foreground group-hover:text-primary transition-colors motion-reduce:transition-none">
                    {task.title}
                  </span>
                </div>
                {task.owner ? (
                  <span className="text-xs text-muted-foreground" data-testid="vy-rail-task-owner">
                    {t('preparedBy', { name: task.owner })}
                  </span>
                ) : null}
                <div className="flex items-center justify-between w-full">
                  <span className="text-xs text-muted-foreground">{task.timestamp}</span>
                  {task.status === 'needsInput' && <Badge variant="destructive">{t('filters.needsInput')}</Badge>}
                  {task.status === 'inProgress' && <Badge variant="default">{t('filters.inProgress')}</Badge>}
                  {task.status === 'readyForReview' && <Badge variant="success">{t('filters.readyForReview')}</Badge>}
                  {task.status === 'suggested' && <Badge variant="secondary">{t('filters.suggested')}</Badge>}
                  {task.status === 'tracking' && <Badge variant="outline">{t('filters.tracking')}</Badge>}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
