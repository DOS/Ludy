// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "cn"
import { X } from "lucide-react"

import { Button } from "./button.tsx"

interface FilterChip {
  id: string
  label: string
  value?: string
  onRemove: () => void
  removeLabel?: string
}

interface ActiveFilterChipsProps extends React.ComponentProps<"div"> {
  chips: readonly FilterChip[]
  onClearAll?: () => void
  clearAllLabel?: string
}

function ActiveFilterChips({
  chips,
  onClearAll,
  clearAllLabel = "Clear all",
  className,
  ...props
}: ActiveFilterChipsProps) {
  if (chips.length === 0) return null

  return (
    <div
      data-slot="active-filter-chips"
      className={cn("flex flex-wrap items-center gap-1.5", className)}
      {...props}
    >
      {chips.map((chip) => (
        <span
          key={chip.id}
          data-slot="filter-chip"
          className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 py-0.5 pr-1 pl-2 text-xs text-foreground"
        >
          <span className="text-muted-foreground">{chip.label}</span>
          {chip.value ? (
            <span className="font-medium text-foreground">{chip.value}</span>
          ) : null}
          <button
            type="button"
            onClick={chip.onRemove}
            aria-label={chip.removeLabel ?? `Remove ${chip.label}`}
            className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 max-md:-my-3 max-md:-mr-1 max-md:min-h-11 max-md:min-w-11"
          >
            <X aria-hidden="true" className="size-3" />
          </button>
        </span>
      ))}
      {onClearAll ? (
        <Button type="button" variant="ghost" size="xs" onClick={onClearAll}>
          {clearAllLabel}
        </Button>
      ) : null}
    </div>
  )
}

type FilterBarVariant = "standalone" | "embedded"

interface FilterBarProps extends React.ComponentProps<"div"> {
  variant?: FilterBarVariant | undefined
  search?: React.ReactNode
  filters?: React.ReactNode
  viewSwitch?: React.ReactNode
  actions?: React.ReactNode
  activeChips?: React.ReactNode
  hasActiveFilters?: boolean | undefined
  onClearAll?: (() => void) | undefined
  clearLabel?: string | undefined
}

function FilterBar({
  variant = "standalone",
  search,
  filters,
  viewSwitch,
  actions,
  activeChips,
  hasActiveFilters = false,
  onClearAll,
  clearLabel = "Clear filters",
  className,
  ...props
}: FilterBarProps) {
  const showInlineClear = Boolean(hasActiveFilters && onClearAll)
  const hasRight = Boolean(viewSwitch || actions)

  return (
    <div
      data-slot="filter-bar"
      data-variant={variant}
      className={cn(
        "flex flex-col gap-2",
        variant === "embedded" &&
          "border-b border-border bg-muted/40 px-4 py-2.5",
        className
      )}
      {...props}
    >
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          {search}
          {filters}
          {showInlineClear ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-slot="filter-bar-clear"
              onClick={onClearAll}
              className="ml-auto text-muted-foreground hover:text-foreground"
            >
              {clearLabel}
            </Button>
          ) : null}
        </div>
        {hasRight ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {viewSwitch}
            {actions}
          </div>
        ) : null}
      </div>
      {activeChips ? (
        <div data-slot="filter-bar-chips">{activeChips}</div>
      ) : null}
    </div>
  )
}

export {
  FilterBar,
  ActiveFilterChips,
  type FilterChip,
  type FilterBarProps,
  type FilterBarVariant,
  type ActiveFilterChipsProps,
}
