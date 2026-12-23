// SPDX-License-Identifier: AGPL-3.0-only
// Cross-app module availability helpers (ADR-0053, Wave 32A Slice 2 #10309).
// Checks both deployment installation (getConfig().modules) and per-org effective enablement (orpc.org.apps)
// so disabled modules trigger zero cross-app queries and render zero cross-app controls.
import { useQuery } from '@tanstack/react-query';
import { orpc } from './api.ts';
import { getConfig } from './auth.ts';

export function isModuleDeployed(moduleId: string): boolean {
  try {
    return getConfig().modules.includes(moduleId);
  } catch {
    return false;
  }
}

export function useCrossAppModuleEnabled(moduleId: string, active = true): boolean {
  const deployed = active && isModuleDeployed(moduleId);
  const orgApps = useQuery({
    ...orpc.org.apps.queryOptions(),
    enabled: deployed,
    retry: false,
  });
  if (!deployed) return false;
  return orgApps.data?.apps?.find((app) => app.id === moduleId)?.effective === true;
}

export function useProjectsAppEnabled(active = true): boolean {
  return useCrossAppModuleEnabled('projects', active);
}

export function useCrmAppEnabled(active = true): boolean {
  return useCrossAppModuleEnabled('crm', active);
}

export function useEmailAppEnabled(active = true): boolean {
  return useCrossAppModuleEnabled('email', active);
}

export function useNotesAppEnabled(active = true): boolean {
  return useCrossAppModuleEnabled('notes', active);
}

export function useMessengerAppEnabled(active = true): boolean {
  return useCrossAppModuleEnabled('messenger', active);
}

export function useFinanceAppEnabled(active = true): boolean {
  return useCrossAppModuleEnabled('finance', active);
}
