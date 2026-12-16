// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "cn"

interface SegmentedControlContextValue {
  value: string
  onValueChange: (value: string) => void
  disabled: boolean
  size: "sm" | "default"
  hasIndicator: boolean
}

interface IndicatorBox {
  x: number
  y: number
  width: number
  height: number
  animate: boolean
}

const SegmentedControlContext = React.createContext<SegmentedControlContextValue | null>(null)

export interface SegmentedControlProps<Value extends string = string> extends Omit<React.ComponentProps<"div">, "onChange"> {
  value: Value
  onValueChange: (value: Value) => void
  disabled?: boolean
  size?: "sm" | "default"
}

// A compact single-choice segmented toggle (DESIGN.md 4.6) using WAI-ARIA radiogroup semantics, 28-32px desktop
// height, 44x44px mobile hit targets under md, and arrow-key roving focus.
function SegmentedControl<Value extends string = string>({
  className,
  value,
  onValueChange,
  disabled = false,
  size = "default",
  onKeyDown,
  children,
  ...props
}: SegmentedControlProps<Value>) {
  const groupRef = React.useRef<HTMLDivElement>(null)
  const measuredRef = React.useRef(false)
  const prevValueRef = React.useRef<Value>(value)
  const [indicator, setIndicator] = React.useState<IndicatorBox | null>(null)

  React.useEffect(() => {
    const root = groupRef.current
    if (!root) return
    const radios = Array.from(root.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'))
    const active = radios.find((el) => el.getAttribute("aria-checked") === "true") ?? radios[0]
    for (const el of radios) el.tabIndex = el === active ? 0 : -1
  }, [value, disabled, children])

  const measure = React.useCallback((animate: boolean) => {
    const root = groupRef.current
    if (!root) return
    const active = root.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')
    if (!active) {
      setIndicator(null)
      return
    }
    let x = active.offsetLeft
    let y = active.offsetTop
    let width = active.offsetWidth
    let height = active.offsetHeight
    if (width <= 0 || height <= 0) {
      const rect = active.getBoundingClientRect()
      const rootRect = root.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      width = rect.width
      height = rect.height
      x = rect.left - rootRect.left - root.clientLeft
      y = rect.top - rootRect.top - root.clientTop
    }
    const nextAnimate = measuredRef.current && animate
    measuredRef.current = true
    setIndicator((prev) => {
      if (prev && prev.x === x && prev.y === y && prev.width === width && prev.height === height) {
        if (!nextAnimate || prev.animate) return prev
        return { ...prev, animate: true }
      }
      return { x, y, width, height, animate: nextAnimate }
    })
  }, [])

  React.useLayoutEffect(() => {
    const valueChanged = prevValueRef.current !== value
    prevValueRef.current = value
    measure(valueChanged)
  }, [value, size, measure])

  React.useLayoutEffect(() => {
    const root = groupRef.current
    if (!root) return
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => measure(false)) : null
    const observeRadios = () => {
      if (!resizeObserver) return
      resizeObserver.disconnect()
      resizeObserver.observe(root)
      for (const el of root.querySelectorAll<HTMLElement>('[role="radio"]')) {
        resizeObserver.observe(el)
      }
    }
    observeRadios()
    const isIndicatorNode = (node: Node) =>
      node instanceof HTMLElement && node.getAttribute("data-slot") === "segmented-control-indicator"
    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((mutations) => {
            const itemsChanged = mutations.some(
              (m) =>
                m.type === "characterData" ||
                [...m.addedNodes, ...m.removedNodes].some((n) => !isIndicatorNode(n))
            )
            if (!itemsChanged) return
            observeRadios()
            measure(false)
          })
        : null
    mutationObserver?.observe(root, { childList: true, subtree: true, characterData: true })
    return () => {
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [measure])

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    onKeyDown?.(event)
    if (event.defaultPrevented || disabled) return
    const root = groupRef.current
    if (!root) return
    const radios = Array.from(root.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'))
    if (radios.length === 0) return
    const current = event.target instanceof HTMLElement ? radios.indexOf(event.target as HTMLButtonElement) : -1
    if (current === -1) return

    let nextIndex: number | null = null
    if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIndex = (current + 1) % radios.length
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") nextIndex = (current - 1 + radios.length) % radios.length
    else if (event.key === "Home") nextIndex = 0
    else if (event.key === "End") nextIndex = radios.length - 1

    if (nextIndex === null) return
    event.preventDefault()
    const target = radios[nextIndex]
    if (!target) return
    target.focus()
    target.click()
  }

  const hasIndicator = indicator !== null

  const contextValue = React.useMemo<SegmentedControlContextValue>(
    () => ({
      value,
      onValueChange: (next) => onValueChange(next as Value),
      disabled,
      size,
      hasIndicator,
    }),
    [value, onValueChange, disabled, size, hasIndicator]
  )

  return (
    <SegmentedControlContext.Provider value={contextValue}>
      <div
        ref={groupRef}
        role="radiogroup"
        data-slot="segmented-control"
        data-size={size}
        aria-disabled={disabled || undefined}
        onKeyDown={handleKeyDown}
        className={cn(
          "relative inline-flex w-fit items-center gap-0.5 rounded-lg bg-muted p-0.5 text-muted-foreground",
          size === "sm" ? "h-7 max-md:h-auto" : "h-8 max-md:h-auto",
          className
        )}
        {...props}
      >
        {indicator ? (
          <span
            aria-hidden="true"
            data-slot="segmented-control-indicator"
            data-animate={indicator.animate ? "" : undefined}
            style={{
              width: indicator.width,
              height: indicator.height,
              translate: `${indicator.x}px ${indicator.y}px`,
            }}
            className={cn(
              "pointer-events-none absolute top-0 left-0 z-0 rounded-md bg-background shadow-xs forced-colors:border forced-colors:border-[Highlight]",
              indicator.animate && "motion-safe:transition-[translate,width,height] motion-safe:duration-(--dur-med) motion-safe:ease-(--ease-out-expo)"
            )}
          />
        ) : null}
        {children}
      </div>
    </SegmentedControlContext.Provider>
  )
}

export interface SegmentedControlItemProps extends Omit<React.ComponentProps<"button">, "type" | "role" | "aria-checked"> {
  value: string
}

function SegmentedControlItem({ className, value, disabled: itemDisabled = false, onClick, children, ...props }: SegmentedControlItemProps) {
  const ctx = React.useContext(SegmentedControlContext)
  if (!ctx) throw new Error("SegmentedControlItem must be used inside SegmentedControl")

  const checked = ctx.value === value
  const isDisabled = ctx.disabled || itemDisabled

  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      aria-disabled={isDisabled || undefined}
      disabled={isDisabled}
      tabIndex={checked ? 0 : -1}
      data-slot="segmented-control-item"
      data-value={value}
      data-state={checked ? "on" : "off"}
      data-active={checked ? "" : undefined}
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented && !isDisabled && !checked) ctx.onValueChange(value)
      }}
      className={cn(
        "ludy-tactile relative z-[1] inline-flex items-center justify-center gap-1 rounded-md border border-transparent font-medium whitespace-nowrap select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring motion-safe:active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 max-md:min-h-11 max-md:min-w-11 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        ctx.size === "sm" ? "h-6 min-w-7 px-2 text-xs [&_svg:not([class*='size-'])]:size-3.5" : "h-7 min-w-8 px-2.5 text-sm [&_svg:not([class*='size-'])]:size-4",
        checked ? (ctx.hasIndicator ? "text-foreground" : "bg-background text-foreground shadow-xs forced-colors:border-[Highlight]") : "text-muted-foreground hover:text-foreground",
        className
      )}
      {...props}
    >
      {children}
    </button>
  )
}

export { SegmentedControl, SegmentedControlItem }
