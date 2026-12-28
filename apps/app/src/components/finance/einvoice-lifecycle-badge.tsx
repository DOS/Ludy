// SPDX-License-Identifier: AGPL-3.0-only
// E-invoice lifecycle status badge (Wave 33-3, Refs #13540).
// Always pairs an icon with readable text (never color-only) and wraps cleanly on mobile viewports.
import { useTranslations } from 'use-intl';
import type { EInvoicePullPreviewLifecycleStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { ProjectIcon, type ProjectIconName } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';

interface LifecycleBadgeMeta {
  readonly variant: 'success' | 'warning' | 'brand' | 'destructive';
  readonly icon: ProjectIconName;
}

const LIFECYCLE_BADGE_META: Readonly<Record<EInvoicePullPreviewLifecycleStatus, LifecycleBadgeMeta>> = {
  active: { variant: 'success', icon: 'check' },
  adjusted_original: { variant: 'warning', icon: 'flag' },
  adjusted: { variant: 'brand', icon: 'edit' },
  replaced: { variant: 'destructive', icon: 'repeat' },
  cancelled: { variant: 'destructive', icon: 'remove' },
};

export interface EinvoiceLifecycleBadgeProps {
  status: EInvoicePullPreviewLifecycleStatus;
  className?: string | undefined;
  'data-testid'?: string | undefined;
}

export function EinvoiceLifecycleBadge({
  status,
  className,
  'data-testid': testId,
}: EinvoiceLifecycleBadgeProps) {
  const t = useTranslations('einvoicePull');
  const meta = LIFECYCLE_BADGE_META[status];
  return (
    <Badge
      variant={meta.variant}
      data-lifecycle-status={status}
      data-testid={testId ?? `einvoice-lifecycle-badge-${status}`}
      className={cn('h-auto max-w-full gap-1 whitespace-normal py-0.5 text-left leading-snug', className)}
    >
      <ProjectIcon name={meta.icon} className="size-3 shrink-0" />
      <span>{t(`lifecycle.${status}`)}</span>
    </Badge>
  );
}
