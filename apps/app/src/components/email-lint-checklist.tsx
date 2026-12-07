// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { EmailTemplateLintIssue } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { TOUCH_BUTTON } from '../lib/touch.ts';

export function EmailLintChecklist({
  issues,
  testId = 'email-lint-checklist',
}: {
  issues: readonly EmailTemplateLintIssue[];
  testId?: string;
}) {
  const t = useTranslations('email.lint');
  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity === 'warning');
  const hasErrors = errors.length > 0;
  const [expanded, setExpanded] = useState(hasErrors);

  useEffect(() => {
    if (hasErrors) {
      setExpanded(true);
    }
  }, [hasErrors]);

  if (issues.length === 0) {
    return (
      <div
        className="rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground"
        role="status"
        data-testid={testId}
      >
        <span className="font-medium text-foreground">{t('title')}:</span> {t('clean')}
      </div>
    );
  }

  return (
    <div
      className={
        hasErrors
          ? 'space-y-2 rounded-md border border-destructive bg-destructive/10 p-3 text-xs'
          : 'space-y-2 rounded-md border border-proposal bg-proposal/10 p-3 text-xs'
      }
      role={hasErrors ? 'alert' : 'note'}
      data-testid={testId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className={hasErrors ? 'font-medium text-destructive' : 'font-medium text-foreground'}>
            {t('title')}
          </span>
          {errors.length > 0 && <Badge variant="destructive">{t('errorBadge')} ({errors.length})</Badge>}
          {warnings.length > 0 && <Badge variant="outline">{t('warningBadge')} ({warnings.length})</Badge>}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          className={`${TOUCH_BUTTON} px-2 text-xs`}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? t('hideDetails') : t('showDetails')}
        </Button>
      </div>
      {expanded && (
        <ul className="space-y-1.5 border-t border-border/60 pt-2">
          {issues.map((issue, idx) => (
            <li key={`${issue.code}-${issue.path}-${idx}`} className="flex flex-wrap items-start gap-2">
              <Badge variant={issue.severity === 'error' ? 'destructive' : 'outline'}>
                {t(`codes.${issue.code}`)}
              </Badge>
              <span className={issue.severity === 'error' ? 'text-destructive' : 'text-foreground'}>
                {issue.detail}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
