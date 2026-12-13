import { cn } from "cn"
import { Loader2Icon } from "lucide-react"
import { HEAVY_ICON_STROKE } from "./icon-defaults.tsx"

type SpinnerProps = React.ComponentProps<"svg"> & {
  label?: string | undefined
}

function Spinner({ className, label, role, "aria-label": ariaLabel, "aria-labelledby": ariaLabelledBy, "aria-hidden": ariaHidden, ...props }: SpinnerProps) {
  const accessibleLabel = label ?? ariaLabel
  const isDecorative = ariaHidden === true || ariaHidden === "true" || (!accessibleLabel && !ariaLabelledBy)
  const resolvedRole = isDecorative ? undefined : (role ?? (label ? "status" : undefined))
  const a11yProps = isDecorative
    ? { "aria-hidden": true as const }
    : {
        ...(resolvedRole !== undefined ? { role: resolvedRole } : {}),
        ...(accessibleLabel !== undefined ? { "aria-label": accessibleLabel } : {}),
        ...(ariaLabelledBy !== undefined ? { "aria-labelledby": ariaLabelledBy } : {}),
        ...(ariaHidden !== undefined ? { "aria-hidden": ariaHidden } : {}),
      }
  return (
    <Loader2Icon data-slot="spinner" strokeWidth={HEAVY_ICON_STROKE} className={cn("size-4 animate-spin", className)} {...a11yProps} {...props} />
  )
}

export { Spinner }
