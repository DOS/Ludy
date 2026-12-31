// SPDX-License-Identifier: AGPL-3.0-only
// Compact accessible (i) info popover trigger shared across Settings pages and management drawers (#14097).
// Delegates to @ludy/ui InfoPopover for full click, touch (44px on mobile), keyboard, and screen-reader support.
import type { ReactNode } from 'react';
import { InfoPopover } from '@ludy/ui/components/info-popover';

export interface InfoTipProps {
  label: string;
  title?: string | undefined;
  children: ReactNode;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  className?: string | undefined;
}

export function InfoTip({
  label,
  title,
  children,
  side = 'top',
  align = 'start',
  className,
}: InfoTipProps) {
  return (
    <InfoPopover
      label={label}
      {...(title ? { title } : {})}
      side={side}
      align={align}
      {...(className ? { className } : {})}
    >
      {children}
    </InfoPopover>
  );
}
