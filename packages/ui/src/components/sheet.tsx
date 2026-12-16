// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"
import { cn } from "cn"
import { XIcon } from "lucide-react"
import { Button } from "./button.tsx"

// A panel that slides in from the right edge for side detail and short forms (DESIGN.md §4.5): the same Base UI dialog
// underneath, so focus moves into the panel, Tab stays inside it, Escape or the close button cancels, and focus returns
// to the trigger. Full screen on a phone, a column from sm up.
function Sheet({ ...props }: DialogPrimitive.Root.Props) {
  return <DialogPrimitive.Root data-slot="sheet" {...props} />
}

function SheetTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose({ ...props }: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="sheet-close" {...props} />
}

function SheetOverlay({ className, ...props }: DialogPrimitive.Backdrop.Props) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="sheet-overlay"
      className={cn(
        "fixed inset-0 isolate z-50 bg-foreground/30 data-closed:pointer-events-none",
        className
      )}
      {...props}
    />
  )
}

// The close button has no visible text, so its accessible name comes from the caller, in the screen's language.
function SheetContent({
  className,
  children,
  closeLabel,
  side = "right",
  showCloseButton = true,
  ...props
}: DialogPrimitive.Popup.Props & {
  closeLabel: string
  side?: "left" | "right"
  showCloseButton?: boolean
}) {
  const sideClasses = side === "left" ? "inset-y-0 left-0" : "inset-y-0 right-0"
  return (
    <DialogPrimitive.Portal data-slot="sheet-portal">
      <SheetOverlay />
      <DialogPrimitive.Popup
        data-slot="sheet-content"
        data-side={side}
        className={cn(
          "fixed z-50 flex h-dvh w-full flex-col bg-popover text-sm text-popover-foreground shadow-sm [--tw-inset-shadow:var(--specular-top)] ring-1 ring-foreground/10 outline-none overscroll-contain data-closed:pointer-events-none sm:max-w-md",
          sideClasses,
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="sheet-close"
            aria-label={closeLabel}
            render={<Button variant="ghost" size="icon-sm" className="absolute top-3 right-3" />}
          >
            <XIcon aria-hidden="true" />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPrimitive.Portal>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      // Room on the right for the close button, so a long title does not run under it.
      className={cn("flex flex-col gap-1 border-b border-border p-4 pr-14", className)}
      {...props}
    />
  )
}

// The scrolling middle of the panel: the fields. The header and the footer stay in view.
// Uses scroll-fade-y mask tokens driven by data-scroll-top/data-scroll-bottom instead of
// ScrollTimeline so el.getAnimations({ subtree: true }) never waits on perpetual scroll animations.
function SheetBody({ className, ref, onScroll, ...props }: React.ComponentProps<"div">) {
  const localRef = React.useRef<HTMLDivElement>(null)

  const syncScrollFade = React.useCallback((el: HTMLDivElement | null) => {
    if (!el) return
    const top = el.scrollTop > 2
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2
    if (top !== el.hasAttribute("data-scroll-top")) {
      if (top) el.setAttribute("data-scroll-top", "")
      else el.removeAttribute("data-scroll-top")
    }
    if (bottom !== el.hasAttribute("data-scroll-bottom")) {
      if (bottom) el.setAttribute("data-scroll-bottom", "")
      else el.removeAttribute("data-scroll-bottom")
    }
  }, [])

  React.useLayoutEffect(() => {
    const el = localRef.current
    if (!el) return
    const observed = new Set<Element>()
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => syncScrollFade(el)) : null
    const observeChildren = () => {
      if (!ro) return
      const next = new Set<Element>()
      for (let i = 0; i < el.childNodes.length; i += 1) {
        const child = el.childNodes[i]
        if (child && child.nodeType === 1) {
          const elem = child as unknown as Element
          next.add(elem)
          if (!observed.has(elem)) {
            ro.observe(elem)
            observed.add(elem)
          }
        }
      }
      for (const prev of observed) {
        if (!next.has(prev)) {
          ro.unobserve?.(prev)
          observed.delete(prev)
        }
      }
    }
    syncScrollFade(el)
    ro?.observe(el)
    observeChildren()
    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            observeChildren()
            syncScrollFade(el)
          })
        : null
    mo?.observe(el, { childList: true, subtree: true })
    return () => {
      ro?.disconnect()
      mo?.disconnect()
    }
  }, [syncScrollFade])

  const mergedRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      localRef.current = node
      if (typeof ref === "function") {
        const cleanup = ref(node)
        if (typeof cleanup === "function") {
          return () => {
            localRef.current = null
            cleanup()
          }
        }
      } else if (ref) {
        ref.current = node
      }
      return undefined
    },
    [ref]
  )

  return (
    <div
      data-slot="sheet-body"
      ref={mergedRef}
      onScroll={(event) => {
        syncScrollFade(event.currentTarget)
        onScroll?.(event)
      }}
      className={cn("scroll-fade-y flex-1 overflow-y-auto overscroll-contain p-4", className)}
      {...props}
    />
  )
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("flex flex-col-reverse gap-2 border-t border-border p-4 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  )
}

function SheetTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="sheet-title"
      className={cn("text-base leading-snug font-medium text-foreground", className)}
      {...props}
    />
  )
}

function SheetDescription({ className, ...props }: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetOverlay,
  SheetTitle,
  SheetTrigger,
}
