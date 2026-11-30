// SPDX-License-Identifier: AGPL-3.0-only
// Shared warning for bank statement rows left out because their date cell held no digit while carrying an amount (#2188).
// Shown in both the browser import preview and the Inbox staged statement card.
import { useTranslations } from 'use-intl';
import type { SkippedStatementRow } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';

export const SKIPPED_STATEMENT_ROWS_SHOWN = 10;

export function SkippedStatementRowsAlert({
  rows,
  count,
  testId,
  className,
}: {
  rows: readonly SkippedStatementRow[];
  count?: number;
  testId: string;
  className?: string;
}) {
  const t = useTranslations('bank');
  const f = useFormat();
  const totalCount = Math.max(count ?? 0, rows.length);
  if (totalCount === 0) return null;
  const shown = rows.slice(0, SKIPPED_STATEMENT_ROWS_SHOWN);
  const more = Math.max(0, totalCount - shown.length);
  const items = shown
    .map((row) =>
      row.amount !== null
        ? t('skippedRowItem', { row: String(row.rowNo), amount: f.money(row.amount) })
        : t('skippedRowItemNoAmount', { row: String(row.rowNo) }),
    )
    .join(', ');
  return (
    <Alert className={cn('border-warning/30 bg-warning/10 text-warning', className)} role="note" data-testid={testId}>
      <AlertDescription className="text-warning">
        {shown.length > 0 ? t('skippedRowsWarning', { count: totalCount, items, more }) : t('skippedRowsCountWarning', { count: totalCount })}
      </AlertDescription>
    </Alert>
  );
}
