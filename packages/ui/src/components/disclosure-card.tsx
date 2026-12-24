// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "cn"
import { ChevronRight } from "lucide-react"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./collapsible.tsx"

interface DisclosureCardProps extends Omit<React.ComponentProps<"div">, "title"> {
  title: React.ReactNode
  summary?: React.ReactNode | undefined
  badge?: React.ReactNode | undefined
  defaultOpen?: boolean | undefined
  open?: boolean | undefined
  onOpenChange?: ((open: boolean) => void) | undefined
  keepMounted?: boolean | undefined
  children: React.ReactNode
}

function DisclosureCard({
  title,
  summary,
  badge,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  keepMounted = false,
  className,
  children,
  ...props
}: DisclosureCardProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const isControlled = controlledOpen !== undefined
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen

  const triggerId = React.useId()
  const contentId = React.useId()

  function handleOpenChange(next: boolean) {
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  return (
    <Collapsible
      data-slot="disclosure-card"
      open={isOpen}
      onOpenChange={handleOpenChange}
      render={<div {...props} />}
      className={cn(
        "overflow-clip rounded-xl border border-border bg-card text-card-foreground",
        className
      )}
    >
      <CollapsibleTrigger
        id={triggerId}
        aria-controls={contentId}
        className="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
      >
        <span className="flex min-w-0 flex-1 items-start gap-2.5">
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "mt-0.5 size-4 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-(--dur-med) motion-safe:ease-(--ease-out-expo)",
              isOpen && "rotate-90"
            )}
          />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-medium text-foreground">{title}</span>
            {summary ? (
              <span className="text-xs text-muted-foreground">{summary}</span>
            ) : null}
          </span>
        </span>
        {badge ? <span className="shrink-0">{badge}</span> : null}
      </CollapsibleTrigger>
      <CollapsibleContent
        id={contentId}
        role="region"
        aria-labelledby={triggerId}
        data-slot="disclosure-card-content"
        keepMounted={keepMounted}
        className="ludy-disclosure-content text-sm"
      >
        <div className="min-h-0 min-w-0 overflow-clip">
          <div className="border-t border-border px-4 py-3">
            {children}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

export { DisclosureCard, type DisclosureCardProps }
