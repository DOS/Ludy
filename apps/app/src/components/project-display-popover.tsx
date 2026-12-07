// SPDX-License-Identifier: AGPL-3.0-only
// Linear-style Display popover for Projects (Wave 14B Slice 2, #6947):
// Persists Show empty columns, Show sub-issues, and individual card property pills per user.
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import { cn } from '@ludy/ui/lib/utils';
import {
  PROJECT_DISPLAY_PROPERTIES,
  isDefaultProjectDisplayPrefs,
  type ProjectDisplayPrefs,
  type ProjectDisplayPrefsActions,
  type ProjectDisplayProperty,
} from '../lib/project-display-prefs.ts';

type DisplayPropertyLabelKey = `display.props.${ProjectDisplayProperty}`;

const PROPERTY_LABEL_KEYS: Record<ProjectDisplayProperty, DisplayPropertyLabelKey> = {
  id: 'display.props.id',
  priority: 'display.props.priority',
  milestone: 'display.props.milestone',
  labels: 'display.props.labels',
  dueDate: 'display.props.dueDate',
  assignee: 'display.props.assignee',
};

export function ProjectDisplayPopover({
  prefs,
  actions,
}: {
  prefs: ProjectDisplayPrefs;
  actions: ProjectDisplayPrefsActions;
}) {
  const t = useTranslations('projects');
  const customized = !isDefaultProjectDisplayPrefs(prefs);

  return (
    <Popover>
      <PopoverTrigger
        data-testid="project-display-button"
        aria-label={t('display.button')}
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn(
              'relative min-h-11 gap-1.5 px-2.5 text-xs md:min-h-7',
              customized && 'border-primary/40 bg-primary/5 text-primary',
            )}
          />
        }
      >
        <ProjectIcon name="filters" className="size-3.5 shrink-0" />
        <span>{t('display.button')}</span>
        {customized && (
          <span
            data-testid="project-display-active-dot"
            aria-hidden="true"
            className="size-1.5 rounded-full bg-primary"
          />
        )}
      </PopoverTrigger>
      <PopoverContent data-testid="project-display-popover" align="end" className="w-80 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle className="text-xs font-semibold">{t('display.title')}</PopoverTitle>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!customized}
            onClick={actions.reset}
            data-testid="project-display-reset"
            className="h-auto min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-6"
          >
            {t('display.reset')}
          </Button>
        </div>

        <div className="mt-3 space-y-1 border-b border-border pb-3">
          <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md px-1 text-xs text-foreground hover:bg-muted/50 md:min-h-8">
            <span>{t('display.showEmptyCols')}</span>
            <Switch
              data-testid="display-toggle-empty-cols"
              checked={prefs.showEmptyCols}
              onCheckedChange={(checked) => actions.setShowEmptyCols(checked)}
            />
          </label>
          <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md px-1 text-xs text-foreground hover:bg-muted/50 md:min-h-8">
            <span>{t('display.showSubIssues')}</span>
            <Switch
              data-testid="display-toggle-sub-issues"
              checked={prefs.showSubIssues}
              onCheckedChange={(checked) => actions.setShowSubIssues(checked)}
            />
          </label>
        </div>

        <div className="mt-3">
          <p className="mb-2 text-[11px] font-medium text-muted-foreground">
            {t('display.propertiesHeading')}
          </p>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('display.propertiesHeading')}>
            {PROJECT_DISPLAY_PROPERTIES.map((prop) => {
              const active = prefs.properties[prop];
              return (
                <button
                  key={prop}
                  type="button"
                  aria-pressed={active}
                  data-testid={`display-prop-${prop}`}
                  onClick={() => actions.toggleProperty(prop)}
                  className={cn(
                    'inline-flex min-h-11 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                    active
                      ? 'border-primary/40 bg-primary/10 text-primary'
                      : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                >
                  {t(PROPERTY_LABEL_KEYS[prop])}
                </button>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
