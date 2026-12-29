// SPDX-License-Identifier: AGPL-3.0-only
// Clickable pill for a task or a proposal a Vy turn refers to (#13586). Title and status come from the member's own
// activity list, never from the reply; a record that is not in the list shows its kind only, and the drawer checks access.
import { useTranslations } from 'use-intl';
import type { VyActivityLifecycleStatus } from '@ludy/kernel-contract';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import type { VyEntityRef } from '../../lib/vy-tool-trace.ts';

export interface VyKnownEntity {
  title: string;
  lifecycleStatus?: VyActivityLifecycleStatus | undefined;
}

export function VyEntityChip({
  entity,
  known,
  onOpen,
}: {
  entity: VyEntityRef;
  known: VyKnownEntity | null;
  onOpen: (entity: VyEntityRef) => void;
}) {
  const t = useTranslations('coworkerChat.entityChip');
  const tStatus = useTranslations('vyWorkspace.tasksRail.status');
  const kind = t(`kind.${entity.type}`);

  return (
    <button
      type="button"
      onClick={() => onOpen(entity)}
      data-testid="vy-entity-chip"
      data-vy-entity-ref={`${entity.type}:${entity.id}`}
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1 text-xs font-medium text-foreground hover:border-primary/40 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-safe:transition-colors',
        PHONE_TARGET,
      )}
    >
      <NavIcon name={entity.type === 'task' ? 'tasks' : 'inbox'} className="size-3.5 shrink-0 text-muted-foreground" />
      {known ? <span className="sr-only">{kind}: </span> : null}
      <span className="min-w-0 truncate">{known?.title ?? kind}</span>
      {known?.lifecycleStatus ? (
        <span className="shrink-0 text-muted-foreground">· {tStatus(known.lifecycleStatus)}</span>
      ) : null}
      <NavIcon name="chevronRight" className="size-3.5 shrink-0 text-muted-foreground" />
    </button>
  );
}
