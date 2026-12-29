// SPDX-License-Identifier: AGPL-3.0-only
// React context exposing OrgLayout's AppRail pin state and synced toggle handler to child workspace routes
// (for example the Calendar header's 1-click "Ghim lên thanh trái" button, #13243).
import { createContext, useContext, type ReactNode } from 'react';
import type { NavItem } from './apps.ts';

export interface AppRailPinContextValue {
  readonly pinnedPaths: ReadonlySet<string>;
  readonly togglePin: ((to: NavItem['to']) => void) | undefined;
  readonly unpinItem?: ((to: NavItem['to']) => void) | undefined;
}

const DEFAULT_VALUE: AppRailPinContextValue = {
  pinnedPaths: new Set<string>(),
  togglePin: undefined,
  unpinItem: undefined,
};

const AppRailPinContext = createContext<AppRailPinContextValue>(DEFAULT_VALUE);

export function AppRailPinProvider({
  value,
  children,
}: {
  value: AppRailPinContextValue;
  children: ReactNode;
}) {
  return <AppRailPinContext.Provider value={value}>{children}</AppRailPinContext.Provider>;
}

export function useAppRailPinControl(): AppRailPinContextValue {
  return useContext(AppRailPinContext);
}
