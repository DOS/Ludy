// SPDX-License-Identifier: AGPL-3.0-only
import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible"
import { cn } from "cn"

function Collapsible({ ...props }: CollapsiblePrimitive.Root.Props) {
  return <CollapsiblePrimitive.Root data-slot="collapsible" {...props} />
}

function CollapsibleTrigger({ ...props }: CollapsiblePrimitive.Trigger.Props) {
  return <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" {...props} />
}

// Smooth native 0 <-> auto height reveal powered by `:root { interpolate-size: allow-keywords; }`
// with instant functional degradation in browsers without `interpolate-size` and under reduced motion.
// Uses `overflow-clip` instead of `overflow-hidden` so the animating panel never becomes a programmatic
// scroll container: otherwise `scrollIntoView()` or focus during the opening height transition scrolls
// `scrollTop > 0` and clamps back toward 0 on subsequent frames, shifting controls under the pointer
// between mousedown and mouseup and silently dropping clicks (#12433).
function CollapsibleContent({
  className,
  keepMounted = false,
  render,
  ...props
}: CollapsiblePrimitive.Panel.Props) {
  return (
    <CollapsiblePrimitive.Panel
      data-slot="collapsible-content"
      keepMounted={keepMounted}
      render={
        render ??
        ((renderProps, state) => (
          <div {...renderProps} inert={!state.open ? true : undefined} />
        ))
      }
      className={cn(
        "overflow-clip opacity-100 h-auto data-starting-style:h-0 data-starting-style:opacity-0 data-ending-style:h-0 data-ending-style:opacity-0 data-closed:h-0 data-closed:opacity-0 data-closed:pointer-events-none motion-safe:transition-[height,opacity] motion-safe:duration-(--dur-med) motion-safe:ease-(--ease-out-expo)",
        className
      )}
      {...props}
    />
  )
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent }
