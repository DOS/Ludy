// SPDX-License-Identifier: AGPL-3.0-only
// Shape-matched zero-CLS loading skeletons (aria-busy="true", never role="status") for /hr/employees (#9371).
import { useTranslations } from 'use-intl';
import { Card } from '@ludy/ui/components/card';
import { Skeleton } from '@ludy/ui/components/skeleton';

const TABLE_CELL_WIDTHS = ['w-28', 'w-24', 'w-20', 'w-24', 'w-20', 'w-16', 'w-16'] as const;

export function EmployeeDetailSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <Card
      className="mb-6 block space-y-5 p-4"
      aria-busy="true"
      data-testid="hr-employee-detail-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex items-center justify-between gap-2">
        <Skeleton className="h-6 w-52" />
        <Skeleton className="h-8 w-16 rounded-md" />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {Array.from({ length: 10 }, (_, idx) => (
          <div key={idx} className="space-y-1.5">
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-4 w-44 max-w-full" />
          </div>
        ))}
      </div>
      <div className="space-y-2 border-t border-border pt-4">
        <Skeleton className="h-4 w-36" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-9 w-full" />
      </div>
    </Card>
  );
}

export function QueueCardsSkeleton({
  rows = 3,
  showActions = true,
  testId,
}: {
  rows?: number;
  showActions?: boolean;
  testId: string;
}) {
  const tCommon = useTranslations('common');
  return (
    <div className="divide-y divide-border rounded-md bg-muted/30" aria-busy="true" data-testid={testId}>
      <span className="sr-only">{tCommon('loading')}</span>
      {Array.from({ length: rows }, (_, idx) => (
        <div key={idx} className="space-y-2.5 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Skeleton className="h-4 w-36" />
              <Skeleton className="h-5 w-20 rounded-full" />
              <Skeleton className="h-5 w-24 rounded-full" />
            </div>
            <Skeleton className="h-7 w-16 rounded-md" />
          </div>
          <Skeleton className="h-3.5 w-64 max-w-full" />
          {showActions && (
            <div className="flex flex-wrap items-center gap-2">
              <Skeleton className="h-9 min-w-48 flex-1" />
              <Skeleton className="h-9 w-24 rounded-md" />
              <Skeleton className="h-9 w-20 rounded-md" />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function HrDataTableSkeleton({
  columns,
  rows = 3,
  showFilterBar = false,
  testId,
}: {
  columns: number;
  rows?: number;
  showFilterBar?: boolean;
  testId: string;
}) {
  const tCommon = useTranslations('common');
  const colCount = Math.max(1, Math.min(columns, 7));
  return (
    <div className="space-y-3" aria-busy="true" data-testid={testId}>
      <span className="sr-only">{tCommon('loading')}</span>
      {showFilterBar && (
        <div className="flex flex-wrap gap-2">
          <Skeleton className="h-9 w-24 rounded-md" />
          <Skeleton className="h-9 w-28 rounded-md" />
          <Skeleton className="h-9 w-28 rounded-md" />
        </div>
      )}
      <div className="space-y-2">
        <div className="flex h-9 items-center gap-3 rounded-md bg-muted/40 px-3">
          {Array.from({ length: colCount }, (_, c) => (
            <Skeleton key={c} className={`h-3.5 ${TABLE_CELL_WIDTHS[c % TABLE_CELL_WIDTHS.length]}`} />
          ))}
        </div>
        {Array.from({ length: rows }, (_, r) => (
          <div key={r} className="flex h-9 items-center gap-3 px-3">
            {Array.from({ length: colCount }, (_, c) => (
              <Skeleton key={c} className={`h-4 ${TABLE_CELL_WIDTHS[(c + r) % TABLE_CELL_WIDTHS.length]}`} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function HrHubSkeleton({
  columns,
  rows = 3,
  hasReadinessBanner = false,
  hasStatStrip = true,
  hasToolbar = true,
  testId,
}: {
  columns: number;
  rows?: number;
  hasReadinessBanner?: boolean;
  hasStatStrip?: boolean;
  hasToolbar?: boolean;
  testId: string;
}) {
  const tCommon = useTranslations('common');
  return (
    <div className="space-y-4" aria-busy="true" data-testid={testId}>
      <span className="sr-only">{tCommon('loading')}</span>
      {hasReadinessBanner && (
        <div className="flex flex-wrap gap-2 rounded-lg bg-muted/30 p-3">
          <Skeleton className="h-5 w-44 rounded-full" />
          <Skeleton className="h-5 w-40 rounded-full" />
        </div>
      )}
      {hasStatStrip && (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, idx) => (
            <div key={idx} className="space-y-2 rounded-xl border border-border bg-card px-3 py-2.5">
              <Skeleton className="h-3.5 w-28" />
              <Skeleton className="h-6 w-16" />
            </div>
          ))}
        </div>
      )}
      {hasToolbar && (
        <div className="flex flex-wrap gap-2">
          <Skeleton className="h-8 w-24 rounded-md" />
          <Skeleton className="h-8 w-28 rounded-md" />
          <Skeleton className="h-8 w-28 rounded-md" />
          <Skeleton className="h-8 w-28 rounded-md" />
        </div>
      )}
      <div className="space-y-2">
        <div className="flex h-9 items-center gap-3 rounded-md bg-muted/40 px-3">
          {Array.from({ length: Math.min(columns, 7) }, (_, c) => (
            <Skeleton key={c} className={`h-3.5 ${TABLE_CELL_WIDTHS[c % TABLE_CELL_WIDTHS.length]}`} />
          ))}
        </div>
        {Array.from({ length: rows }, (_, r) => (
          <div key={r} className="flex h-11 items-center gap-3 px-3">
            {Array.from({ length: Math.min(columns, 7) }, (_, c) => (
              <Skeleton key={c} className={`h-4 ${TABLE_CELL_WIDTHS[(c + r) % TABLE_CELL_WIDTHS.length]}`} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function HrActionFeedSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div className="space-y-4" aria-busy="true" data-testid="hr-action-feed-skeleton">
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="space-y-2 rounded-md bg-muted/30 p-3">
        <div className="flex items-center justify-between gap-2">
          <Skeleton className="h-3.5 w-40" />
          <Skeleton className="h-3.5 w-20" />
        </div>
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-4/5" />
      </div>
      <div className="flex flex-wrap gap-2">
        <Skeleton className="h-8 w-24 rounded-md" />
        <Skeleton className="h-8 w-28 rounded-md" />
        <Skeleton className="h-8 w-24 rounded-md" />
      </div>
      <div className="divide-y divide-border rounded-md bg-muted/30">
        {Array.from({ length: 3 }, (_, idx) => (
          <div key={idx} className="flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="space-y-1.5">
              <Skeleton className="h-4 w-56" />
              <Skeleton className="h-3.5 w-40" />
            </div>
            <Skeleton className="h-8 w-20 rounded-md" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function HrKeyValuePanelSkeleton({
  fields = 6,
  rows = 3,
  testId,
}: {
  fields?: number;
  rows?: number;
  testId: string;
}) {
  const tCommon = useTranslations('common');
  return (
    <div className="space-y-4" aria-busy="true" data-testid={testId}>
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="grid gap-3 sm:grid-cols-3">
        {Array.from({ length: fields }, (_, idx) => (
          <div key={idx} className="space-y-1.5">
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-6 w-36 max-w-full" />
          </div>
        ))}
      </div>
      <div className="space-y-2 border-t border-border pt-3">
        {Array.from({ length: rows }, (_, idx) => (
          <Skeleton key={idx} className="h-9 w-full" />
        ))}
      </div>
    </div>
  );
}

export function HrTeamGridSkeleton({
  cards = 3,
  testId,
}: {
  cards?: number;
  testId: string;
}) {
  const tCommon = useTranslations('common');
  return (
    <div className="space-y-4" aria-busy="true" data-testid={testId}>
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: cards }, (_, idx) => (
          <div key={idx} className="space-y-2.5 rounded-md bg-muted/30 p-3">
            <div className="flex items-center justify-between gap-2">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-5 w-16 rounded-full" />
            </div>
            <Skeleton className="h-3.5 w-28" />
            <Skeleton className="h-3.5 w-40" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function HrBulkPreviewSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div className="space-y-3" aria-busy="true" data-testid="hr-bulk-preview-skeleton">
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex flex-wrap gap-2">
        <Skeleton className="h-5 w-24 rounded-full" />
        <Skeleton className="h-5 w-20 rounded-full" />
        <Skeleton className="h-5 w-24 rounded-full" />
      </div>
      <div className="space-y-2 rounded-md bg-muted/30 p-3">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    </div>
  );
}
