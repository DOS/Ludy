import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"
import { Loader2Icon } from "lucide-react"

import { HEAVY_ICON_STROKE } from "./icon-defaults.tsx"

const buttonStyles = cva(
  "group/button ludy-tactile inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-safe:active:not-aria-[haspopup]:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/85 hover:shadow-sm",
        outline:
          "border-border bg-background hover:bg-muted hover:text-foreground hover:shadow-xs aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklab,var(--secondary),var(--foreground)_5%)] hover:shadow-xs aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 focus-visible:outline-destructive dark:bg-destructive/10 dark:hover:bg-destructive/20 dark:hover:text-foreground dark:focus-visible:ring-destructive/40",
        link: "text-primary underline-offset-4 hover:underline",
      },
      // Under the phone breakpoint every size is at least 44px high (and 44 wide for the icon sizes), by min-height so a caller's own
      // class keeps working above it: a finger needs more than the 24 to 36px a pointer does (DESIGN.md 4.1, #3588).
      size: {
        default:
          "h-8 max-md:min-h-11 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-6 max-md:min-h-11 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 max-md:min-h-11 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 max-md:min-h-11 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        icon: "size-8 max-md:min-h-11 max-md:min-w-11",
        "icon-xs":
          "size-6 max-md:min-h-11 max-md:min-w-11 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
        "icon-sm":
          "size-7 max-md:min-h-11 max-md:min-w-11 rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg",
        "icon-lg": "size-9 max-md:min-h-11 max-md:min-w-11",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

// The classes merged, so a variant's border color wins over the base's border-transparent: an outline link
// (buttonVariants on a <Link>) gets its border, as the Button does.
function buttonVariants(props?: Parameters<typeof buttonStyles>[0]) {
  return cn(buttonStyles(props))
}

// `loading` (DESIGN.md 4.1, #2116): the button keeps its label in the flow, invisible but still read, so its width does
// not change, and centers a spinner over it. It sets aria-busy and data-loading and is natively `disabled`, as the other
// busy buttons always were: a second press cannot repeat the action, and the screen reads the outcome from the toast or
// the result, not from a focus that stays on the button. The spinner is aria-hidden and takes the button's icon size
// (size-4, size-3 for xs, size-3.5 for sm), so the accessible name stays the label ("Save", never "Loading Save").
function Button({
  className,
  variant = "default",
  size = "default",
  loading = false,
  disabled,
  children,
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonStyles> & { loading?: boolean }) {
  return (
    <ButtonPrimitive
      data-slot="button"
      data-loading={loading ? "" : undefined}
      aria-busy={loading || undefined}
      disabled={disabled || loading}
      className={cn(loading && "relative", buttonVariants({ variant, size, className }))}
      {...props}
    >
      {loading ? (
        <>
          <span data-slot="button-label" className="inline-flex items-center justify-center gap-[inherit] opacity-0">
            {children}
          </span>
          <Loader2Icon data-slot="button-spinner" aria-hidden="true" strokeWidth={HEAVY_ICON_STROKE} className="absolute inset-0 m-auto animate-spin" />
        </>
      ) : (
        children
      )}
    </ButtonPrimitive>
  )
}

export { Button, buttonVariants }
