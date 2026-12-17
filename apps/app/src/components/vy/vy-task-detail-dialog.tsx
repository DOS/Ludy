// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslations } from 'use-intl';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Button } from '@ludy/ui/components/button';
import { ScrollArea } from '@ludy/ui/components/scroll-area';

export interface VyTaskDetailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  task: {
    id: string;
    title: string;
    status: 'needsInput' | 'readyForReview' | 'suggested' | 'tracking';
    sourceRecords: { id: string; name: string; type: string }[];
    planSteps: string[];
  } | null;
  onApprove: (id: string) => void;
  onStart: (id: string) => void;
}

export function VyTaskDetailDialog({ open, onOpenChange, task, onApprove, onStart }: VyTaskDetailDialogProps) {
  const t = useTranslations('vyWorkspace.taskDetail');

  if (!task) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl sm:max-w-3xl flex flex-col max-h-[85vh]">
        <DialogHeader>
          <DialogTitle>{task.title}</DialogTitle>
          <DialogDescription className="sr-only">{t('title')}</DialogDescription>
        </DialogHeader>

        <ScrollArea className="flex-1 px-1 -mx-1">
          <div className="space-y-6 pb-4">
            <section className="space-y-3">
              <h3 className="text-sm font-semibold text-foreground">{t('sourceRecords')}</h3>
              <div className="rounded-md border border-border bg-muted/30">
                <ul className="divide-y divide-border">
                  {task.sourceRecords.map((record) => (
                    <li key={record.id} className="flex items-center justify-between p-3 text-sm">
                      <span className="font-medium text-foreground">{record.name}</span>
                      <span className="text-muted-foreground">{record.type}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </section>

            <section className="space-y-3">
              <h3 className="text-sm font-semibold text-foreground">{t('plan')}</h3>
              <ol className="relative border-s border-border ml-3 space-y-4">
                {task.planSteps.map((step, idx) => (
                  <li key={idx} className="ms-6">
                    <span className="absolute flex items-center justify-center w-6 h-6 bg-primary/10 rounded-full -start-3 ring-4 ring-background">
                      <span className="text-xs font-semibold text-primary">{idx + 1}</span>
                    </span>
                    <p className="text-sm text-foreground pt-0.5">{step}</p>
                  </li>
                ))}
              </ol>
            </section>
          </div>
        </ScrollArea>

        <DialogFooter className="pt-4 border-t border-border mt-auto">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Đóng
          </Button>
          {task.status === 'readyForReview' ? (
            <Button onClick={() => onApprove(task.id)}>{t('approve')}</Button>
          ) : (
            <Button onClick={() => onStart(task.id)}>{t('startTask')}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
