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

interface StatCardProps extends React.ComponentProps<"div"> {
  label: string
  value: React.ReactNode
  delta?: string
  deltaTone?: StatDeltaTone
  hint?: string
  info?: React.ReactNode
  href?: string
}

function StatCard({
  label,
  value,
  delta,
  deltaTone = "neutral",
  hint,
  info,
  href,
  className,
  ...props
}: StatCardProps) {
  return (
    <div
      data-slot="stat-card"
      className={cn(
        "relative flex flex-col gap-1.5 rounded-xl border border-border bg-card p-4 text-card-foreground",
        href && "transition-colors hover:bg-muted/40",
        className
      )}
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
        ) : (
          <span className="text-xs font-medium text-muted-foreground">
            {label}
          </span>
        )}
        {info ? <div className="relative z-10 shrink-0">{info}</div> : null}
      </div>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
          {value}
        </span>
        {delta ? (
          <span
            data-slot="stat-delta"
            data-tone={deltaTone}
            className={cn(
              "text-xs font-medium tabular-nums",
              deltaTone === "positive" && "text-success",
              deltaTone === "negative" && "text-destructive",
              deltaTone === "neutral" && "text-muted-foreground"
            )}
          >
            {delta}
          </span>
        ) : null}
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
  type StatDeltaTone,
}
