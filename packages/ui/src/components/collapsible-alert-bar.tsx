// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "cn"
import { AlertTriangle, ChevronDown, Info } from "lucide-react"

type CollapsibleAlertBarTone = "warning" | "info"

interface CollapsibleAlertBarProps
  extends Omit<React.ComponentProps<"div">, "title"> {
  title: React.ReactNode
  count?: number | undefined
  tone?: CollapsibleAlertBarTone | undefined
  defaultOpen?: boolean | undefined
  open?: boolean | undefined
  onOpenChange?: ((open: boolean) => void) | undefined
  actions?: React.ReactNode
  children?: React.ReactNode
}

function CollapsibleAlertBar({
  title,
  count,
  tone = "warning",
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  actions,
  children,
  className,
  ...props
}: CollapsibleAlertBarProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const isControlled = controlledOpen !== undefined
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen

  const triggerId = React.useId()
  const contentId = React.useId()

  function handleToggle() {
    const next = !isOpen
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  const hasContent = Boolean(children)

  const headerContent = (
    <>
      {tone === "warning" ? (
        <AlertTriangle
          aria-hidden="true"
          className="size-4 shrink-0 text-warning"
        />
      ) : (
        <Info
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
      )}
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
        {title}
      </span>
      {count !== undefined ? (
        <span
          data-slot="collapsible-alert-bar-count"
          className={cn(
            "inline-flex shrink-0 items-center justify-center rounded-full px-2 py-0.5 text-xs font-medium tabular-nums whitespace-nowrap",
            tone === "warning" && "bg-warning/15 text-foreground",
            tone === "info" && "bg-muted text-muted-foreground"
          )}
        >
          {count}
        </span>
      ) : null}
    </>
  )

  return (
    <div
      data-slot="collapsible-alert-bar"
      data-tone={tone}
      data-open={hasContent && isOpen ? "" : undefined}
      className={cn(
        "overflow-hidden rounded-lg border text-sm",
        tone === "warning" &&
          "border-warning/30 bg-warning/10 text-foreground",
        tone === "info" && "border-border bg-muted/50 text-foreground",
        className
      )}
      {...props}
    >
      <div className="flex items-center gap-2">
        {hasContent ? (
          <button
            id={triggerId}
            type="button"
            data-slot="collapsible-alert-bar-trigger"
            aria-expanded={isOpen}
            aria-controls={isOpen ? contentId : undefined}
            onClick={handleToggle}
            className="flex min-h-9 min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left transition-colors outline-none hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset max-md:min-h-11"
          >
            {headerContent}
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform duration-150",
                isOpen && "rotate-180"
              )}
            />
          </button>
        ) : (
          <div
            data-slot="collapsible-alert-bar-header"
            className="flex min-h-9 min-w-0 flex-1 items-center gap-2 px-3 py-2"
          >
            {headerContent}
          </div>
        )}
        {actions ? (
          <div
            data-slot="collapsible-alert-bar-actions"
            className="flex shrink-0 items-center gap-1.5 pr-2 [&_a]:max-md:min-h-11 [&_a]:max-md:min-w-11 [&_button]:max-md:min-h-11 [&_button]:max-md:min-w-11"
          >
            {actions}
          </div>
        ) : null}
      </div>
      {hasContent && isOpen ? (
        <div
          id={contentId}
          role="region"
          aria-labelledby={triggerId}
          data-slot="collapsible-alert-bar-content"
          className={cn(
            "border-t px-3 py-2.5 text-sm text-foreground",
            tone === "warning" && "border-warning/20 bg-card/80",
            tone === "info" && "border-border bg-card/80"
          )}
        >
          {children}
        </div>
      ) : null}
    </div>
  )
}

export {
  CollapsibleAlertBar,
  type CollapsibleAlertBarProps,
  type CollapsibleAlertBarTone,
}
