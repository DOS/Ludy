// SPDX-License-Identifier: AGPL-3.0-only
// Label for a task assigned to the org root (assigneePositionId === null):
// owners see "Tôi" / "Me", everyone else sees "Chủ công ty" / "Owner" (#6941).
import { useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { orpc } from './api.ts';

export function rootAssigneeLabel(
  role: string | null | undefined,
  labels: { self: string; owner: string },
): string {
  return role === 'owner' ? labels.self : labels.owner;
}

export function useRootAssigneeLabel(): string {
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const me = useQuery(orpc.me.get.queryOptions());
  const t = useTranslations('tasks');
  const role = me.data?.orgs?.find((o) => o.slug === slug)?.role;
  return rootAssigneeLabel(role, { self: t('rootAssigneeSelf'), owner: t('rootAssignee') });
}
