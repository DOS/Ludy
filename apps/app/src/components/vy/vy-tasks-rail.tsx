import { flushSync } from 'react-dom';
// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { ScrollArea } from '@ludy/ui/components/scroll-area';
import { Badge } from '@ludy/ui/components/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@ludy/ui/components/select';

export type TaskStatus = 'all' | 'needsInput' | 'readyForReview' | 'suggested' | 'tracking';

export interface TaskItem {
  id: string;
  title: string;
  status: TaskStatus;
  timestamp: string;
  sourceRecords: { id: string; name: string; type: string }[];
  planSteps: string[];
}

export interface VyTasksRailProps {
  filter: TaskStatus;
  onFilterChange: (status: TaskStatus) => void;
  tasks: TaskItem[];
  onSelectTask: (task: TaskItem) => void;
}

export function VyTasksRail({ filter, onFilterChange, tasks, onSelectTask }: VyTasksRailProps) {
  const t = useTranslations('vyWorkspace.tasksRail');
  
  const statuses: TaskStatus[] = ['all', 'needsInput', 'readyForReview', 'suggested', 'tracking'];

  return (
    <div className="flex flex-col h-full bg-muted/20 border-l border-border w-80 shrink-0">
      <div className="p-4 border-b border-border flex items-center justify-between">
        <h2 className="font-semibold text-foreground">{t('title')}</h2>
      </div>
      
      <div className="p-4 border-b border-border">
        <Select value={filter} onValueChange={(v) => onFilterChange(v as TaskStatus)}>
          <SelectTrigger className="w-full">
            <SelectValue placeholder={t('filters.all')} />
          </SelectTrigger>
          <SelectContent>
            {statuses.map(s => (
              <SelectItem key={s} value={s}>{t(`filters.${s}`)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <ScrollArea className="flex-1">
        {tasks.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            {t('empty')}
          </div>
        ) : (
          <div className="divide-y divide-border">
            {tasks.map(task => (
              <button
                key={task.id}
                onClick={() => {
                  if (typeof document !== 'undefined' && 'startViewTransition' in document && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                    (document as any).startViewTransition(() => {
                      flushSync(() => {
                        onSelectTask(task);
                      });
                    });
                  } else {
                    onSelectTask(task);
                  }
                }}
                className="w-full text-left p-4 hover:bg-muted/50 transition-all duration-300 ease-out flex flex-col gap-2 group [@container-type:inline-size] motion-safe:starting:opacity-0 motion-safe:starting:translate-y-2 opacity-100 translate-y-0"
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="text-sm font-medium text-foreground group-hover:text-primary transition-colors">
                    {task.title}
                  </span>
                </div>
                <div className="flex items-center justify-between w-full">
                  <span className="text-xs text-muted-foreground">{task.timestamp}</span>
                  {task.status === 'needsInput' && <Badge variant="destructive">{t('filters.needsInput')}</Badge>}
                  {task.status === 'readyForReview' && <Badge variant="success" className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30">{t('filters.readyForReview')}</Badge>}
                  {task.status === 'suggested' && <Badge variant="secondary">{t('filters.suggested')}</Badge>}
                  {task.status === 'tracking' && <Badge variant="outline">{t('filters.tracking')}</Badge>}
                </div>
              </button>
            ))}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}
