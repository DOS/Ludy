// SPDX-License-Identifier: AGPL-3.0-only
// Fallback macOS hiddenInset drag strip for screens without GlobalTopBar or PhoneHeader (/login, /mfa, /reset-password,
// /onboarding, /oauth/interaction/$uid, not-found, and root error pages). Hidden via CSS whenever OrgLayout mounts its
// own draggable top bar (#14199).
import { hasDesktopInsetTitleBar } from '../lib/desktop-bridge.ts';

export function DesktopDragStrip() {
  if (!hasDesktopInsetTitleBar()) return null;
  return (
    <div
      aria-hidden="true"
      data-testid="desktop-drag-strip"
      className="ludy-desktop-drag-strip fixed inset-x-0 top-0 z-10 h-10 [-webkit-app-region:drag] print:hidden"
    />
  );
}
