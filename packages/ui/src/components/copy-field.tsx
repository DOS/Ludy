// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "cn"
import { Check, Copy } from "lucide-react"

import { Button } from "./button.tsx"
import { HEAVY_ICON_STROKE } from "./icon-defaults.tsx"
import { Input } from "./input.tsx"

interface CopyFieldProps {
  value: string
  label?: string | undefined
  masked?: boolean | undefined
  mono?: boolean | undefined
  copyLabel?: string | undefined
  copiedLabel?: string | undefined
  copyAriaLabel?: string | undefined
  inputAriaLabel?: string | undefined
  inputTestId?: string | undefined
  inputRef?: React.Ref<HTMLInputElement> | undefined
  inputClassName?: string | undefined
  buttonClassName?: string | undefined
  onCopied?: ((value: string) => void) | undefined
  onCopyError?: (() => void) | undefined
  className?: string | undefined
}

function CopyField({
  value,
  label,
  masked = false,
  mono = true,
  copyLabel = "Copy",
  copiedLabel = "Copied",
  copyAriaLabel,
  inputAriaLabel,
  inputTestId,
  inputRef,
  inputClassName,
  buttonClassName,
  onCopied,
  onCopyError,
  className,
}: CopyFieldProps) {
  const inputId = React.useId()
  const [copied, setCopied] = React.useState(false)
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  async function handleCopy() {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value)
      } else {
        onCopyError?.()
        return
      }
      setCopied(true)
      onCopied?.(value)
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        setCopied(false)
        timerRef.current = null
      }, 2000)
    } catch {
      // Clipboard write may be denied in insecure contexts; leave state unchanged.
      onCopyError?.()
    }
  }

  return (
    <div
      data-slot="copy-field"
      className={cn("flex flex-col gap-1.5", className)}
    >
      {label ? (
        <label
          htmlFor={inputId}
          className="text-xs font-medium text-muted-foreground"
        >
          {label}
        </label>
      ) : null}
      <div className="flex items-center gap-2">
        <Input
          ref={inputRef}
          id={inputId}
          type={masked ? "password" : "text"}
          value={value}
          readOnly
          aria-label={inputAriaLabel}
          data-testid={inputTestId}
          onFocus={masked ? undefined : (event) => event.currentTarget.select()}
          className={cn(
            "flex-1 bg-muted/40",
            mono && "font-mono text-xs",
            inputClassName
          )}
        />
        <Button
          type="button"
          variant="outline"
          size="default"
          className={buttonClassName}
          onClick={() => {
            void handleCopy()
          }}
          aria-label={copyAriaLabel ?? (copied ? copiedLabel : copyLabel)}
        >
          {copied ? (
            <Check
              aria-hidden="true"
              strokeWidth={HEAVY_ICON_STROKE}
              className="size-4 text-success"
            />
          ) : (
            <Copy aria-hidden="true" className="size-4" />
          )}
          <span>{copied ? copiedLabel : copyLabel}</span>
        </Button>
        {/* Keep the polite live region mounted while toggling role="status" only when copied so SSR checks do not see an idle status landmark. */}
        <span role={copied ? "status" : undefined} aria-live="polite" className="sr-only">
          {copied ? copiedLabel : ""}
        </span>
      </div>
    </div>
  )
}

export { CopyField, type CopyFieldProps }
