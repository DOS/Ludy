// SPDX-License-Identifier: AGPL-3.0-only
// Accessible smooth CSS disclosure wrapper using grid-template-rows (0fr -> 1fr) and reduced-motion-guarded transitions (#9221).
import { useId, useState, type ReactNode } from 'react';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { ChevronRightIcon } from './meeting-ux-icons.tsx';

export interface SmoothDisclosureProps {
  openLabel: string;
  closedLabel: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  describedBy?: string | undefined;
  testId?: string;
  toggleTestId?: string;
  contentTestId?: string;
  className?: string;
  buttonClassName?: string;
  children: ReactNode;
}

export function SmoothDisclosure({
  openLabel,
  closedLabel,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  describedBy,
  testId,
  toggleTestId,
  contentTestId,
  className,
  buttonClassName,
  children,
}: SmoothDisclosureProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;
  const contentId = useId();

  const handleToggle = () => {
    const next = !isOpen;
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div
      className={cn('meetings-disclosure', className)}
      data-open={isOpen ? 'true' : 'false'}
      data-testid={testId}
    >
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={isOpen}
          aria-controls={contentId}
          {...(describedBy ? { 'aria-describedby': describedBy } : {})}
          onClick={handleToggle}
          className={cn('min-h-8 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11', buttonClassName)}
          data-testid={toggleTestId}
        >
          <ChevronRightIcon className="meetings-disclosure-chevron size-3.5 shrink-0" />
          <span>{isOpen ? openLabel : closedLabel}</span>
        </Button>
      </div>
      <div
        id={contentId}
        aria-hidden={!isOpen || undefined}
        inert={!isOpen}
        className="meetings-disclosure-grid"
        data-testid={contentTestId}
      >
        <div className="meetings-disclosure-inner">
          {children}
        </div>
      </div>
    </div>
  );
}
