// SPDX-License-Identifier: AGPL-3.0-only
import { Separator as SeparatorPrimitive } from "@base-ui/react/separator"
import { cn } from "cn"

interface SeparatorProps extends SeparatorPrimitive.Props {
  orientation?: "horizontal" | "vertical"
  decorative?: boolean
}

function Separator({
  orientation = "horizontal",
  decorative = true,
  className,
  ...props
}: SeparatorProps) {
  return (
    <SeparatorPrimitive
      data-slot="separator"
      orientation={orientation}
      role={decorative ? "none" : "separator"}
      aria-hidden={decorative ? true : undefined}
      className={cn(
        "shrink-0 bg-border",
        orientation === "horizontal" ? "h-px w-full" : "h-full w-px self-stretch",
        className
      )}
      {...props}
    />
  )
}

export { Separator, type SeparatorProps }
