// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { PreviewCard as PreviewCardPrimitive } from "@base-ui/react/preview-card"
import { cn } from "cn"
import { renderInertWhenClosed } from "./popup-motion.ts"

function HoverCard({ delay = 300, ...props }: PreviewCardPrimitive.Root.Props) {
  return <PreviewCardPrimitive.Root data-slot="hover-card" delay={delay} {...props} />
}

function HoverCardTrigger({ ...props }: PreviewCardPrimitive.Trigger.Props) {
  return <PreviewCardPrimitive.Trigger data-slot="hover-card-trigger" {...props} />
}

function HoverCardContent({
  className,
  container,
  align = "center",
  side = "bottom",
  sideOffset = 6,
  ...props
}: PreviewCardPrimitive.Popup.Props &
  Pick<PreviewCardPrimitive.Portal.Props, "container"> &
  Pick<PreviewCardPrimitive.Positioner.Props, "align" | "side" | "sideOffset">) {
  return (
    <PreviewCardPrimitive.Portal container={container}>
      <PreviewCardPrimitive.Positioner
        className="isolate z-50 outline-none"
        render={renderInertWhenClosed}
        positionMethod="fixed"
        align={align}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={12}
      >
        <PreviewCardPrimitive.Popup
          role="tooltip"
          data-slot="hover-card-content"
          className={cn(
            "w-64 max-w-[calc(100vw-2rem)] origin-(--transform-origin) rounded-md border bg-popover p-4 text-sm text-popover-foreground shadow-md outline-none data-closed:pointer-events-none",
            className
          )}
          {...props}
        />
      </PreviewCardPrimitive.Positioner>
    </PreviewCardPrimitive.Portal>
  )
}

export { HoverCard, HoverCardTrigger, HoverCardContent }
