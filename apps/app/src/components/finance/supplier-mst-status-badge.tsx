// SPDX-License-Identifier: AGPL-3.0-only
// Supplier MST operating-status badge (Wave 33-3, Refs #13540).
// Always pairs an icon with readable text (never color-only) and wraps cleanly on narrow mobile viewports.
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon, type ProjectIconName } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';

export type SupplierMstBadgeStatus =
  | 'active'
  | 'inactive'
  | 'suspended'
  | 'closed'
  | 'abandoned'
  | 'not_found'
  | 'missing_source'
  | 'unknown';

const KNOWN_STATUSES: ReadonlySet<string> = new Set<SupplierMstBadgeStatus>([
  'active',
  'inactive',
  'suspended',
  'closed',
  'abandoned',
  'not_found',
  'missing_source',
  'unknown',
]);

export function normalizeSupplierMstBadgeStatus(raw: string | null | undefined): SupplierMstBadgeStatus {
  if (!raw) return 'unknown';
  const normalized = raw.trim().toLowerCase();
  if (KNOWN_STATUSES.has(normalized)) return normalized as SupplierMstBadgeStatus;
  return 'unknown';
}

interface BadgeMeta {
  readonly variant: 'success' | 'warning' | 'destructive' | 'outline';
  readonly projectIcon?: ProjectIconName;
  readonly navIcon?: 'info';
}

const MST_BADGE_META: Readonly<Record<SupplierMstBadgeStatus, BadgeMeta>> = {
  active: { variant: 'success', projectIcon: 'check' },
  suspended: { variant: 'warning', projectIcon: 'clock' },
  inactive: { variant: 'destructive', projectIcon: 'remove' },
  closed: { variant: 'destructive', projectIcon: 'archive' },
  abandoned: { variant: 'destructive', projectIcon: 'alertTriangle' },
  not_found: { variant: 'destructive', projectIcon: 'unlink' },
  missing_source: { variant: 'outline', projectIcon: 'file' },
  unknown: { variant: 'outline', navIcon: 'info' },
};

export interface SupplierMstStatusBadgeProps {
  status: string | null | undefined;
  className?: string | undefined;
  'data-testid'?: string | undefined;
}

export function SupplierMstStatusBadge({
  status,
  className,
  'data-testid': testId,
}: SupplierMstStatusBadgeProps) {
  const t = useTranslations('supplierRisk');
  const resolved = normalizeSupplierMstBadgeStatus(status);
  const meta = MST_BADGE_META[resolved];
  return (
    <Badge
      variant={meta.variant}
      data-mst-status={resolved}
      data-testid={testId ?? `supplier-mst-badge-${resolved}`}
      className={cn('h-auto max-w-full gap-1 whitespace-normal py-0.5 text-left leading-snug', className)}
    >
      {meta.projectIcon ? (
        <ProjectIcon name={meta.projectIcon} className="size-3 shrink-0" />
      ) : (
        <NavIcon name={meta.navIcon ?? 'info'} className="size-3 shrink-0" />
      )}
      <span>{t(`mstStatus.${resolved}`)}</span>
    </Badge>
  );
}
