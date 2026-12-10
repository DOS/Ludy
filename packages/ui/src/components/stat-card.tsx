// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "cn"

type StatStripColumns = 2 | 3 | 4

interface StatStripProps extends React.ComponentProps<"div"> {
  columns?: StatStripColumns
}

function StatStrip({
  columns = 4,
  className,
  children,
  ...props
}: StatStripProps) {
  return (
    <div
      data-slot="stat-strip"
      data-columns={columns}
      className={cn(
        "grid grid-cols-2 gap-4",
        columns === 3 && "lg:grid-cols-3",
        columns === 4 && "lg:grid-cols-4",
        className
      )}
      {...props}
    >
      {children}
    </div>
  )
}

type StatDeltaTone = "positive" | "negative" | "neutral"
type StatCardDensity = "default" | "compact"

interface StatCardProps
  extends Omit<React.HTMLAttributes<HTMLElement>, "onClick"> {
  label: string
  value: React.ReactNode
  delta?: string | undefined
  deltaTone?: StatDeltaTone | undefined
  hint?: string | undefined
  info?: React.ReactNode
  href?: string | undefined
  density?: StatCardDensity | undefined
  onClick?: ((event: React.MouseEvent<HTMLButtonElement>) => void) | undefined
  active?: boolean | undefined
}

function StatCard({
  label,
  value,
  delta,
  deltaTone = "neutral",
  hint,
  info,
  href,
  density = "default",
  onClick,
  active = false,
  className,
  ...props
}: StatCardProps) {
  const isInteractiveButton = Boolean(onClick) && !href

  const cardClasses = cn(
    "relative flex flex-col rounded-xl border border-border bg-card text-card-foreground",
    density === "default" && "gap-1.5 p-4",
    density === "compact" && "gap-1 px-3 py-2.5",
    (href || isInteractiveButton) && "transition-colors hover:bg-muted/40",
    active && "border-primary bg-primary/5",
    className
  )

  const valueClasses = cn(
    "font-semibold tracking-tight text-foreground tabular-nums whitespace-nowrap",
    density === "default" && "text-2xl",
    density === "compact" && "text-lg"
  )

  const deltaNode = delta ? (
    <span
      data-slot="stat-delta"
      data-tone={deltaTone}
      className={cn(
        "text-xs font-medium tabular-nums whitespace-nowrap",
        deltaTone === "positive" && "text-success",
        deltaTone === "negative" && "text-destructive",
        deltaTone === "neutral" && "text-muted-foreground"
      )}
    >
      {delta}
    </span>
  ) : null

  if (isInteractiveButton && !info) {
    return (
      <button
        type="button"
        data-slot="stat-card"
        data-density={density}
        data-active={active ? "" : undefined}
        aria-pressed={active}
        onClick={onClick}
        className={cn(
          cardClasses,
          "w-full cursor-pointer text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-md:min-h-11"
        )}
        {...props}
      >
        <span className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            {label}
          </span>
        </span>
        <span className="flex flex-wrap items-baseline gap-2">
          <span className={valueClasses}>{value}</span>
          {deltaNode}
        </span>
        {hint ? (
          <span className="text-xs text-muted-foreground">{hint}</span>
        ) : null}
      </button>
    )
  }

  return (
    <div
      data-slot="stat-card"
      data-density={density}
      data-active={active ? "" : undefined}
      className={cn(cardClasses, isInteractiveButton && "max-md:min-h-11")}
      {...props}
    >
      <div className="flex items-center justify-between gap-2">
        {href ? (
          <a
            href={href}
            className="text-xs font-medium text-muted-foreground outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-ring/50"
          >
            {label}
          </a>
        ) : isInteractiveButton ? (
          <button
            type="button"
            aria-pressed={active}
            onClick={onClick}
            className="cursor-pointer text-left text-xs font-medium text-muted-foreground outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-ring/50 max-md:min-h-11"
          >
            {label}
          </button>
        ) : (
          <span className="text-xs font-medium text-muted-foreground">
            {label}
          </span>
        )}
        {info ? <div className="relative z-10 shrink-0">{info}</div> : null}
      </div>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className={valueClasses}>{value}</span>
        {deltaNode}
      </div>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  )
}

export {
  StatStrip,
  StatCard,
  type StatStripProps,
  type StatStripColumns,
  type StatCardProps,
  type StatCardDensity,
  type StatDeltaTone,
}
