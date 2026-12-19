// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight trigger button for the lazy-loaded MyWorkVyPlannerPanel (#10089).
import { useQuery } from '@tanstack/react-query';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import type { RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { orpc } from '../../lib/api.ts';

export function MyWorkVyPlannerTrigger({
  slug,
  open,
  onToggle,
  buttonRef,
}: {
  slug: string;
  open: boolean;
  onToggle: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
}) {
  const t = useTranslations('myWork.vyPlanner');
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  if (!role || role === 'viewer') return null;
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="outline"
      size="sm"
      className="gap-1.5 max-md:min-h-11"
      aria-expanded={open}
      onClick={onToggle}
      data-testid="my-work-vy-plan-btn"
    >
      <NavIcon name="appAi" className="text-proposal" />
      <span>{t('button')}</span>
    </Button>
  );
}
