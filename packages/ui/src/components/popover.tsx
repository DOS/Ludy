// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"
import { cn } from "cn"
import { renderInertWhenClosed } from "./popup-motion.ts"

// A small panel opened from a button (DESIGN.md 4.5, "Popover for small pickers"), on Base UI's Popover: the filters of a list sit
// in one, behind a button that shows how many are on. Focus moves into the panel, Escape or a click outside closes it, and focus
// goes back to the button. Unlike a menu it holds fields, so its content is the caller's own.
function Popover({ ...props }: PopoverPrimitive.Root.Props) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />
}

function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

// The panel, placed next to the trigger and never wider than the screen: 20rem from sm up, the screen less a 1rem gutter on a phone.
// `container` lets callers inside a modal <dialog> (the phone drawer) portal inside the dialog's top layer.
function PopoverContent({
  className,
  container,
  align = "end",
  side = "bottom",
  sideOffset = 6,
  ...props
}: PopoverPrimitive.Popup.Props &
  Pick<PopoverPrimitive.Portal.Props, "container"> &
  Pick<PopoverPrimitive.Positioner.Props, "align" | "side" | "sideOffset">) {
  return (
    <PopoverPrimitive.Portal container={container}>
      <PopoverPrimitive.Positioner className="isolate z-50 outline-none" render={renderInertWhenClosed} positionMethod="fixed" align={align} side={side} sideOffset={sideOffset} collisionPadding={16}>
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          className={cn(
            "max-h-(--available-height) w-80 max-w-[calc(100vw-2rem)] origin-(--transform-origin) overflow-y-auto rounded-lg border bg-popover p-4 text-sm text-popover-foreground shadow-sm [--tw-inset-shadow:var(--specular-top)] outline-none data-closed:pointer-events-none",
            className
          )}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  )
}

function PopoverTitle({ className, ...props }: PopoverPrimitive.Title.Props) {
  return <PopoverPrimitive.Title data-slot="popover-title" className={cn("text-sm font-semibold text-foreground", className)} {...props} />
}

export { Popover, PopoverTrigger, PopoverContent, PopoverTitle }
