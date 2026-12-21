// SPDX-License-Identifier: AGPL-3.0-only
// Global Mode v1 Slice 2 (#11156): direct-URL route guard for Vietnam-only statutory routes.
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { isGlobalPack } from '@ludy/kernel-contract';
import { orpc } from '../lib/api.ts';
import { CardSkeleton, LoadError, PageCanvas } from './ui.tsx';
import { GlobalFinanceInfoNote, VnOnlyRouteNotice, type VnOnlySection } from './vn-only-notice.tsx';

export { GlobalFinanceInfoNote, VnOnlyRouteNotice, type VnOnlySection };

export function VnOnlyRouteGuard({ section, children }: { section: VnOnlySection; children: ReactNode }) {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const org = useQuery(orpc.org.get.queryOptions());
  if (org.isError) {
    return (
      <PageCanvas>
        <LoadError error={org.error} refetch={org.refetch} isFetching={org.isFetching} />
      </PageCanvas>
    );
  }
  if (org.isPending || org.data?.slug !== slug) {
    return (
      <PageCanvas>
        <CardSkeleton />
      </PageCanvas>
    );
  }
  if (isGlobalPack(org.data)) {
    return <VnOnlyRouteNotice slug={slug} section={section} />;
  }
  return <>{children}</>;
}
