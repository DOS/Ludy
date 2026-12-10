// SPDX-License-Identifier: AGPL-3.0-only
// Compact initials badge for Vietnamese and international company names using companyInitials().
import { cn } from '@ludy/ui/lib/utils';
import { companyInitials } from '../lib/format.ts';

export function CompanyAvatar({
  name,
  size = 'sm',
  className,
}: {
  name: string;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}) {
  const initials = companyInitials(name);
  if (!initials) return null;
  return (
    <span
      aria-hidden="true"
      data-slot="company-avatar"
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-md border border-border bg-muted text-xs font-semibold tracking-tight text-muted-foreground select-none',
        size === 'xs' && 'size-6',
        size === 'sm' && 'size-7',
        size === 'md' && 'size-8',
        className,
      )}
    >
      {initials}
    </span>
  );
}
