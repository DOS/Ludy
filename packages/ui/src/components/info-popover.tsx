// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "cn"
import { Info } from "lucide-react"

import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "./popover.tsx"

interface InfoPopoverProps {
  label: string
  title?: string
  children: React.ReactNode
  side?: React.ComponentProps<typeof PopoverContent>["side"]
  align?: React.ComponentProps<typeof PopoverContent>["align"]
  container?: React.ComponentProps<typeof PopoverContent>["container"]
  className?: string
}

function InfoPopover({
  label,
  title,
  children,
  side = "top",
  align = "center",
  container,
  className,
}: InfoPopoverProps) {
  return (
    <Popover>
      <PopoverTrigger
        type="button"
        aria-label={label}
        data-slot="info-popover-trigger"
        className={cn(
          "ludy-tactile inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-safe:active:scale-95 md:min-h-7 md:min-w-7",
          className
        )}
      >
        <Info aria-hidden="true" className="size-4" />
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        container={container}
        className="w-auto max-w-sm text-sm leading-relaxed"
      >
        {title ? <PopoverTitle className="mb-1">{title}</PopoverTitle> : null}
        <div className="text-muted-foreground">{children}</div>
      </PopoverContent>
    </Popover>
  )
}

export { InfoPopover, type InfoPopoverProps }
