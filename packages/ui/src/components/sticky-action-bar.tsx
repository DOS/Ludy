// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "cn"

type StickyActionBarPlacement = "card-footer" | "sticky"

interface StickyActionBarProps extends React.ComponentProps<"div"> {
  placement?: StickyActionBarPlacement | undefined
  status?: React.ReactNode
  actions?: React.ReactNode
}

function StickyActionBar({
  placement = "sticky",
  status,
  actions,
  children,
  className,
  ref,
  ...props
}: StickyActionBarProps) {
  return (
    <div
      ref={ref}
      data-slot="sticky-action-bar"
      data-placement={placement}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3 text-card-foreground",
        placement === "sticky" && "sticky bottom-0 z-20 bg-card shadow-sm",
        placement === "card-footer" && "rounded-b-xl bg-muted/50",
        className
      )}
      {...props}
    >
      <div
        data-slot="sticky-action-bar-status"
        aria-live="polite"
        aria-atomic="true"
        className="min-w-0 text-sm text-muted-foreground tabular-nums"
      >
        {status}
      </div>
      <div
        data-slot="sticky-action-bar-actions"
        className="ml-auto flex flex-wrap items-center gap-2 [&_a]:max-md:min-h-11 [&_a]:max-md:min-w-11 [&_button]:max-md:min-h-11 [&_button]:max-md:min-w-11"
      >
        {actions}
        {children}
      </div>
    </div>
  )
}

export {
  StickyActionBar,
  type StickyActionBarProps,
  type StickyActionBarPlacement,
}
