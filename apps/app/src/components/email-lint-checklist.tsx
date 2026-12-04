// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslations } from 'use-intl';
import type { EmailTemplateLintIssue } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';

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
        errors.length > 0
          ? 'space-y-2 rounded-md border border-destructive bg-destructive/10 p-3 text-xs'
          : 'space-y-2 rounded-md border border-proposal bg-proposal/10 p-3 text-xs'
      }
      role={errors.length > 0 ? 'alert' : 'note'}
      data-testid={testId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={errors.length > 0 ? 'font-medium text-destructive' : 'font-medium text-foreground'}>
          {t('title')}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {errors.length > 0 && <Badge variant="destructive">{t('errorBadge')} ({errors.length})</Badge>}
          {warnings.length > 0 && <Badge variant="outline">{t('warningBadge')} ({warnings.length})</Badge>}
        </div>
      </div>
      <ul className="space-y-1.5">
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
    </div>
  );
}
