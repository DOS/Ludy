// SPDX-License-Identifier: AGPL-3.0-only
// Plane-style "Customize navigation" modal for Ludy Cong tac (Wave 14B Slice 1, #6946, DESIGN.md §3.8).
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import {
  useProjectAutomationsTabEnabled,
  useProjectNavMode,
  type ProjectNavMode,
} from '../lib/project-nav-prefs.ts';

export interface ProjectNavCustomizeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const NAV_MODES: readonly ProjectNavMode[] = ['tabbed', 'accordion'];

export function ProjectNavCustomizeDialog({ open, onOpenChange }: ProjectNavCustomizeDialogProps) {
  const t = useTranslations('nav.projectNavCustomize');
  const tc = useTranslations('common');
  const [mode, setMode] = useProjectNavMode();
  const [automationsTabEnabled, setAutomationsTabEnabled] = useProjectAutomationsTabEnabled();

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'ArrowLeft' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const currentIndex = NAV_MODES.indexOf(mode);
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? NAV_MODES.length - 1
          : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
            ? (currentIndex - 1 + NAV_MODES.length) % NAV_MODES.length
            : (currentIndex + 1) % NAV_MODES.length;
    const next = NAV_MODES[nextIndex];
    if (next) {
      setMode(next);
      const radios = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
      radios[nextIndex]?.focus();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" closeLabel={tc('close')} data-testid="project-nav-customize-dialog">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div
          role="radiogroup"
          aria-label={t('groupLabel')}
          onKeyDown={handleKeyDown}
          className="space-y-2.5 py-1"
        >
          {NAV_MODES.map((option) => {
            const selected = mode === option;
            return (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setMode(option)}
                data-testid={`project-nav-mode-${option}`}
                className={cn(
                  'flex min-h-11 w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                  selected
                    ? 'border-primary bg-primary/10 text-foreground'
                    : 'border-border bg-card text-foreground hover:bg-accent/50',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border',
                    selected ? 'border-primary bg-primary text-primary-foreground' : 'border-field-border bg-background',
                  )}
                >
                  {selected && <span className="size-1.5 rounded-full bg-primary-foreground" />}
                </span>
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                    <ProjectIcon name={option === 'tabbed' ? 'board' : 'folderTree'} className="size-4 text-primary" />
                    <span>{t(`modes.${option}.title`)}</span>
                  </span>
                  <span className="block text-xs leading-relaxed text-muted-foreground">
                    {t(`modes.${option}.description`)}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="space-y-2 border-t border-border pt-3">
          <p className="text-xs font-semibold text-foreground">{t('tabsSectionLabel')}</p>
          <button
            type="button"
            role="switch"
            aria-checked={automationsTabEnabled}
            onClick={() => setAutomationsTabEnabled(!automationsTabEnabled)}
            data-testid="project-nav-tab-toggle-automations"
            className={cn(
              'flex min-h-11 w-full items-center justify-between gap-3 rounded-lg border p-3 text-left transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
              automationsTabEnabled
                ? 'border-primary/40 bg-primary/5 text-foreground'
                : 'border-border bg-card text-foreground hover:bg-accent/50',
            )}
          >
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <ProjectIcon name="repeat" className="size-4 text-primary" />
                <span>{t('tabs.automations.title')}</span>
              </span>
              <span className="block text-xs leading-relaxed text-muted-foreground">
                {t('tabs.automations.description')}
              </span>
            </span>
            <span
              aria-hidden="true"
              className={cn(
                'inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors',
                automationsTabEnabled ? 'bg-primary justify-end' : 'bg-muted justify-start',
              )}
            >
              <span className="size-4 rounded-full bg-background shadow-xs" />
            </span>
          </button>
        </div>

        <DialogFooter>
          <Button
            type="button"
            onClick={() => onOpenChange(false)}
            className="max-md:min-h-11"
            data-testid="project-nav-customize-done"
          >
            {t('done')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
