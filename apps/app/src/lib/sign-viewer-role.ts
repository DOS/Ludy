// SPDX-License-Identifier: AGPL-3.0-only
// eSign (#8485): the signed-in person's role in an org, read from the cached `me.get` answer. Used by screens that
// need to say a list may be incomplete for members who are not owner or admin (the HR visibility filter hides
// hr_contract envelopes other people created). The query is guarded so a test or build without the `me` procedure
// reads null instead of throwing.
import { useQuery } from '@tanstack/react-query';
import { orpc } from './api.ts';

export function useSignViewerRole(slug: string, enabled: boolean): string | null {
  const meProcedure = (orpc as { me?: { get?: { queryOptions?: () => unknown } } } | undefined)?.me?.get;
  const hasMeQuery = Boolean(meProcedure?.queryOptions);
  const meQuery = useQuery(
    hasMeQuery
      ? { ...orpc.me.get.queryOptions(), enabled, staleTime: 60_000 }
      : { queryKey: ['me', 'get', 'noop'], queryFn: async () => null, enabled: false },
  );
  if (!slug) return null;
  return meQuery.data?.orgs.find((org) => org.slug === slug)?.role ?? null;
}

export function canManageSignCa(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}
