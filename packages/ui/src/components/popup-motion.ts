// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"

// Marks closing Base UI Positioner containers `inert` synchronously while closed or exiting so
// internal focus guards and popup controls become non-focusable immediately on close.
export function renderInertWhenClosed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches Base UI HTMLProps<any>
  props: React.HTMLAttributes<any> & { ref?: React.Ref<any> | undefined },
  state: { open: boolean }
): React.ReactElement<unknown> {
  return React.createElement("div", state.open ? props : { ...props, inert: true })
}
