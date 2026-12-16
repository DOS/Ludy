// SPDX-License-Identifier: AGPL-3.0-only
// Cross-org-safe optimistic list-queue snapshot and rollback helpers for HR operational review queues (#9371).
import { useEffect, useRef, type RefObject } from 'react';
import type { QueryKey } from '@tanstack/react-query';
import { getCurrentOrg } from '../../lib/http-fetch.ts';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';

export interface OptimisticQueueContext<TItem> {
  startedOrg: string | null;
  queryKey: QueryKey;
  previousRows: readonly TItem[] | undefined;
  itemId: string;
  previousNote: string | undefined;
}

export function useMountedRef(): RefObject<boolean> {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
}

/**
 * Transitions an item's status optimistically, or removes it immediately when a specific
 * status filter excludes the new status.
 */
export function applyOptimisticQueueRow<TItem extends { id: string }>(
  rows: readonly TItem[],
  itemId: string,
  statusFilter: string,
  nextStatus: string,
  updateRow: (row: TItem) => TItem,
): TItem[] {
  if (statusFilter !== '' && statusFilter !== nextStatus) {
    return rows.filter((row) => row.id !== itemId);
  }
  return rows.map((row) => (row.id === itemId ? updateRow(row) : row));
}

export async function prepareOptimisticQueueMutation<TItem extends { id: string }>(args: {
  itemId: string;
  cancelPrefixKey: QueryKey;
  queryKey: QueryKey;
  statusFilter: string;
  nextStatus: string;
  updateRow: (row: TItem) => TItem;
  previousNote: string | undefined;
  clearNote?: () => void;
}): Promise<OptimisticQueueContext<TItem>> {
  const startedOrg = getCurrentOrg();
  args.clearNote?.();

  const qc = queryClient as {
    cancelQueries?: (opts: { queryKey: QueryKey }) => Promise<void>;
    getQueryData?: <T>(key: QueryKey) => T | undefined;
    setQueryData?: <T>(key: QueryKey, updater: T) => void;
  };

  if (typeof qc.cancelQueries === 'function') {
    await qc.cancelQueries({ queryKey: args.cancelPrefixKey });
  }
  // Never write into shared query cache if an org switch moved tenants while cancelling queries.
  if (getCurrentOrg() !== startedOrg) {
    return {
      startedOrg,
      queryKey: args.queryKey,
      previousRows: undefined,
      itemId: args.itemId,
      previousNote: args.previousNote,
    };
  }

  const previousRows = qc.getQueryData?.<readonly TItem[]>(args.queryKey);
  if (previousRows !== undefined && typeof qc.setQueryData === 'function') {
    qc.setQueryData(
      args.queryKey,
      applyOptimisticQueueRow(previousRows, args.itemId, args.statusFilter, args.nextStatus, args.updateRow),
    );
  }

  return {
    startedOrg,
    queryKey: args.queryKey,
    previousRows,
    itemId: args.itemId,
    previousNote: args.previousNote,
  };
}

export function handleOptimisticQueueError<TItem>(args: {
  err: unknown;
  context: OptimisticQueueContext<TItem> | undefined;
  mountedRef: RefObject<boolean>;
  restoreNote?: (itemId: string, note: string) => void;
  formatRollbackToast: (message: string) => string;
}): void {
  const sameOrg = !args.context || args.context.startedOrg === getCurrentOrg();
  const qc = queryClient as {
    setQueryData?: <T>(key: QueryKey, updater: T) => void;
  };
  if (
    args.mountedRef.current &&
    sameOrg &&
    args.context &&
    args.context.previousRows !== undefined &&
    typeof qc.setQueryData === 'function'
  ) {
    qc.setQueryData(args.context.queryKey, args.context.previousRows);
  }
  if (
    args.mountedRef.current &&
    sameOrg &&
    args.context?.previousNote &&
    args.restoreNote
  ) {
    args.restoreNote(args.context.itemId, args.context.previousNote);
  }
  if (sameOrg) {
    toast(args.formatRollbackToast(errorMessage(args.err)), 'error');
  }
}

export function isSameOrgContext<TItem>(context: OptimisticQueueContext<TItem> | undefined): boolean {
  return !context || context.startedOrg === getCurrentOrg();
}
