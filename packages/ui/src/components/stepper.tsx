// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "cn"
import { Check } from "lucide-react"

import { HEAVY_ICON_STROKE } from "./icon-defaults.tsx"

type StepperStatus = "completed" | "current" | "upcoming"

interface StepperStep {
  id: string
  label: string
  description?: string | undefined
  status?: StepperStatus | undefined
  disabled?: boolean | undefined
}

interface StepperProps extends React.ComponentProps<"nav"> {
  steps: readonly StepperStep[]
  currentStep?: number | undefined
  onStepClick?: ((stepIndex: number, step: StepperStep) => void) | undefined
  ariaLabel?: string | undefined
  completedLabel?: string | undefined
}

function resolveStatus(
  step: StepperStep,
  index: number,
  currentStep: number | undefined
): StepperStatus {
  if (step.status) return step.status
  if (currentStep === undefined) return "upcoming"
  if (index < currentStep) return "completed"
  if (index === currentStep) return "current"
  return "upcoming"
}

function Stepper({
  steps,
  currentStep,
  onStepClick,
  ariaLabel,
  completedLabel = "Completed",
  "aria-label": ariaLabelProp,
  className,
  ...props
}: StepperProps) {
  const navLabel = ariaLabel ?? ariaLabelProp ?? "Progress"

  return (
    <nav
      data-slot="stepper"
      aria-label={navLabel}
      className={cn("w-full overflow-x-auto", className)}
      {...props}
    >
      <ol
        data-slot="stepper-list"
        className="flex min-w-max items-center gap-2 py-1"
      >
        {steps.map((step, index) => {
          const status = resolveStatus(step, index, currentStep)
          const isLast = index === steps.length - 1
          const isInteractive = Boolean(onStepClick) && !step.disabled
          const stepNumber = index + 1

          const indicator = (
            <span
              data-slot="stepper-indicator"
              aria-hidden="true"
              className={cn(
                "inline-flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums transition-colors",
                status === "completed" &&
                  "bg-primary text-primary-foreground",
                status === "current" &&
                  "border-2 border-primary bg-card text-primary",
                status === "upcoming" &&
                  "border border-field-border bg-muted/50 text-muted-foreground"
              )}
            >
              {status === "completed" ? (
                <Check
                  aria-hidden="true"
                  strokeWidth={HEAVY_ICON_STROKE}
                  className="size-3.5"
                />
              ) : (
                stepNumber
              )}
            </span>
          )

          const labelBlock = (
            <span className="flex min-w-0 flex-col text-left">
              <span
                className={cn(
                  "text-sm leading-tight whitespace-nowrap",
                  status === "current" && "font-semibold text-foreground",
                  status === "completed" && "font-medium text-foreground",
                  status === "upcoming" && "font-medium text-muted-foreground"
                )}
              >
                {step.label}
                {status === "completed" ? (
                  <span className="sr-only">{` (${completedLabel})`}</span>
                ) : null}
              </span>
              {step.description ? (
                <span className="text-xs text-muted-foreground whitespace-nowrap">
                  {step.description}
                </span>
              ) : null}
            </span>
          )

          return (
            <li
              key={step.id}
              data-slot="stepper-item"
              data-status={status}
              aria-current={
                !isInteractive && status === "current" ? "step" : undefined
              }
              className={cn(
                "flex items-center gap-2",
                !isLast && "flex-1"
              )}
            >
              {isInteractive ? (
                <button
                  type="button"
                  data-slot="stepper-trigger"
                  aria-current={status === "current" ? "step" : undefined}
                  onClick={() => onStepClick?.(index, step)}
                  className="inline-flex min-h-8 items-center gap-2 rounded-lg px-1.5 py-1 transition-colors outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 max-md:min-h-11"
                >
                  {indicator}
                  {labelBlock}
                </button>
              ) : (
                <span
                  data-slot="stepper-step"
                  className={cn(
                    "inline-flex items-center gap-2 px-1.5 py-1",
                    step.disabled && "opacity-50"
                  )}
                >
                  {indicator}
                  {labelBlock}
                </span>
              )}
              {!isLast ? (
                <span
                  data-slot="stepper-connector"
                  aria-hidden="true"
                  className={cn(
                    "h-px min-w-6 flex-1 transition-colors",
                    status === "completed" ? "bg-primary/50" : "bg-border"
                  )}
                />
              ) : null}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

export {
  Stepper,
  type StepperProps,
  type StepperStep,
  type StepperStatus,
}
