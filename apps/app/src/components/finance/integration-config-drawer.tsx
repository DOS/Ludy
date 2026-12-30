// SPDX-License-Identifier: AGPL-3.0-only
// Reusable slide-over configuration drawer and compact summary card for Ludy OPC/SME integrations (Wave 39-1, Refs #13829).
// Backed by @ludy/ui Sheet (Base UI DialogPrimitive) so Tab focus trap, Escape dismiss, backdrop dismiss,
// focus return to trigger, and scroll containment work natively without manual DOM traps.
import { useEffect, useId, useState, type ReactNode } from 'react';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { cn } from '@ludy/ui/lib/utils';

export type IntegrationSummaryBadgeVariant = 'default' | 'secondary' | 'outline' | 'success' | 'warning' | 'destructive' | 'brand';

export interface IntegrationSummaryCardProps {
  readonly title: string;
  readonly description?: string | undefined;
  readonly statusLabel?: string | undefined;
  readonly statusVariant?: IntegrationSummaryBadgeVariant | undefined;
  readonly meta?: ReactNode;
  readonly actionLabel: string;
  readonly actionVariant?: 'default' | 'outline' | 'secondary' | 'ghost' | undefined;
  readonly onOpen: () => void;
  readonly extraActions?: ReactNode;
  readonly role?: 'region' | 'group' | undefined;
  readonly ariaLabel?: string | undefined;
  readonly testId?: string | undefined;
  readonly triggerTestId?: string | undefined;
  readonly className?: string | undefined;
}

/**
 * Compact summary card replacing long inline integration forms on OPC/SME settings pages.
 * Guarantees 44px mobile tap targets and clean wrapping at 375px with zero horizontal overflow.
 */
export function IntegrationSummaryCard({
  title,
  description,
  statusLabel,
  statusVariant = 'secondary',
  meta,
  actionLabel,
  actionVariant = 'outline',
  onOpen,
  extraActions,
  role = 'region',
  ariaLabel,
  testId,
  triggerTestId,
  className,
}: IntegrationSummaryCardProps) {
  const headingId = useId();
  return (
    <Card
      role={role}
      {...(ariaLabel ? { 'aria-label': ariaLabel } : { 'aria-labelledby': headingId })}
      padding="md"
      data-testid={testId}
      className={cn(
        'flex flex-col justify-between gap-3 sm:flex-row sm:items-center',
        className,
      )}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 id={headingId} className="text-sm font-semibold text-foreground break-words">
            {title}
          </h3>
          {statusLabel ? (
            <Badge variant={statusVariant} className="accounting-status-badge h-auto max-w-full whitespace-normal text-left leading-snug">
              {statusLabel}
            </Badge>
          ) : null}
        </div>
        {description ? (
          <p className="text-xs leading-relaxed text-muted-foreground break-words">
            {description}
          </p>
        ) : null}
        {meta ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-xs text-subtle-foreground">
            {meta}
          </div>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {extraActions}
        <Button
          type="button"
          variant={actionVariant}
          size="sm"
          className="h-auto min-h-11 max-w-full whitespace-normal px-4 py-2 sm:min-w-28 focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onOpen}
          data-testid={triggerTestId}
        >
          {actionLabel}
        </Button>
      </div>
    </Card>
  );
}

export interface IntegrationConfigDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description?: string | undefined;
  readonly statusLabel?: string | undefined;
  readonly statusVariant?: IntegrationSummaryBadgeVariant | undefined;
  readonly closeLabel: string;
  readonly footer?: ReactNode;
  readonly dirty?: boolean | undefined;
  readonly dirtyGuardTitle?: string | undefined;
  readonly dirtyDiscardLabel?: string | undefined;
  readonly dirtyKeepEditingLabel?: string | undefined;
  readonly size?: 'md' | 'lg' | 'xl' | undefined;
  readonly testId?: string | undefined;
  readonly children: ReactNode;
}

const SIZE_CLASSES: Readonly<Record<'md' | 'lg' | 'xl', string>> = {
  md: 'sm:max-w-md',
  lg: 'sm:max-w-xl',
  xl: 'sm:max-w-2xl',
};

/**
 * Reusable right-hand slide-over configuration drawer for integration settings.
 * - Full-width on 375px phones, capped column on desktop.
 * - Smooth slide motion obeying prefers-reduced-motion.
 * - Optional inline dirty-state confirmation (no native confirm dialog, zero control jump).
 */
export function IntegrationConfigDrawer({
  open,
  onClose,
  title,
  description,
  statusLabel,
  statusVariant = 'secondary',
  closeLabel,
  footer,
  dirty = false,
  dirtyGuardTitle,
  dirtyDiscardLabel,
  dirtyKeepEditingLabel,
  size = 'lg',
  testId,
  children,
}: IntegrationConfigDrawerProps) {
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  useEffect(() => {
    if (!open || !dirty) {
      setConfirmDiscard(false);
    }
  }, [open, dirty]);

  const requestClose = () => {
    if (dirty && dirtyGuardTitle && dirtyDiscardLabel && dirtyKeepEditingLabel) {
      setConfirmDiscard(true);
      return;
    }
    setConfirmDiscard(false);
    onClose();
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      requestClose();
    }
  };

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetContent
        side="right"
        closeLabel={closeLabel}
        data-testid={testId ?? 'integration-config-drawer'}
        className={cn(
          'w-full max-w-full overflow-x-hidden motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out motion-reduce:transition-none data-starting-style:translate-x-full data-ending-style:translate-x-full data-open:translate-x-0 data-closed:translate-x-full',
          SIZE_CLASSES[size],
        )}
      >
        <SheetHeader className="pr-14">
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle className="break-words">{title}</SheetTitle>
            {statusLabel ? (
              <Badge variant={statusVariant} className="accounting-status-badge h-auto max-w-full whitespace-normal text-left leading-snug">
                {statusLabel}
              </Badge>
            ) : null}
          </div>
          {description ? (
            <SheetDescription className="break-words">{description}</SheetDescription>
          ) : null}
        </SheetHeader>

        {confirmDiscard && dirtyGuardTitle && dirtyDiscardLabel && dirtyKeepEditingLabel ? (
          <div
            role="alert"
            data-testid="integration-drawer-dirty-guard"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-4 py-3 text-xs text-foreground"
          >
            <span className="min-w-0 flex-1 font-medium">{dirtyGuardTitle}</span>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="min-h-11"
                onClick={() => {
                  setConfirmDiscard(false);
                  onClose();
                }}
              >
                {dirtyDiscardLabel}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                onClick={() => setConfirmDiscard(false)}
              >
                {dirtyKeepEditingLabel}
              </Button>
            </div>
          </div>
        ) : null}

        <SheetBody className="min-w-0 overflow-x-hidden space-y-4">
          {children}
        </SheetBody>

        {footer ? (
          <SheetFooter className="flex-wrap gap-2">
            {footer}
          </SheetFooter>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
