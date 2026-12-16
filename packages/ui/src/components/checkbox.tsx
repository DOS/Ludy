import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox"
import { cn } from "cn"
import { CheckIcon, MinusIcon } from "lucide-react"

import { HEAVY_ICON_STROKE } from "./icon-defaults.tsx"

function Checkbox({ className, ...props }: CheckboxPrimitive.Root.Props) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        "peer ludy-tactile relative [&+input[type=checkbox]]:sr-only [&+input[type=hidden]]:sr-only [&+input[type=hidden]+input[type=checkbox]]:sr-only flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-field-border group-has-disabled/field:opacity-50 group-has-[:focus-visible]/field-label:ring-0 group-has-[:focus-visible]/field-label:not-data-checked:border-field-border after:absolute after:-inset-x-3 after:-inset-y-2 max-md:after:-inset-3.5 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-safe:active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 aria-invalid:aria-checked:border-primary dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground data-indeterminate:border-primary data-indeterminate:bg-primary data-indeterminate:text-primary-foreground group-has-[:focus-visible]/field-label:data-checked:border-primary dark:data-checked:bg-primary",
        className
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="group/indicator grid place-content-center text-current [&>svg]:size-3.5 opacity-100 data-starting-style:opacity-0 data-ending-style:opacity-0 transition-opacity duration-(--motion-duration-reduced) motion-safe:scale-100 motion-safe:data-starting-style:scale-75 motion-safe:data-ending-style:scale-75 motion-safe:transition-[opacity,scale,transform] motion-safe:duration-(--dur-fast) motion-safe:ease-(--ease-out-expo) motion-safe:animate-[ludy-check-pop_var(--dur-med)_var(--ease-out-expo)_both]"
      >
        <CheckIcon
          strokeWidth={HEAVY_ICON_STROKE}
          className="group-data-indeterminate/indicator:hidden [&_path]:[stroke-dasharray:24] [&_path]:[stroke-dashoffset:0] motion-safe:[&_path]:animate-[ludy-check-draw_var(--dur-med)_var(--ease-out-expo)_both]"
        />
        <MinusIcon strokeWidth={HEAVY_ICON_STROKE} className="hidden group-data-indeterminate/indicator:block" />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }
