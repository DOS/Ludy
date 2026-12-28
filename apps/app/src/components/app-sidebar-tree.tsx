// SPDX-License-Identifier: AGPL-3.0-only
// Declarative collapsible sidebar tree backed by a single persisted expand state store (#7771).
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@ludy/ui/components/collapsible';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useCallback, useId, useSyncExternalStore, type ReactNode } from 'react';

export const SIDEBAR_TREE_STORAGE_KEY = 'ludy:sidebar-tree:expanded';

const listeners = new Set<() => void>();
let memoryMap: Record<string, boolean> = {};
let lastRaw: string | null | undefined;
let storageWriteFailed = false;
let stopStorageListener: (() => void) | null = null;

function localStorageOrNull(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function readMap(): Record<string, boolean> {
  if (storageWriteFailed) return memoryMap;
  const store = localStorageOrNull();
  if (!store) return memoryMap;
  try {
    const raw = store.getItem(SIDEBAR_TREE_STORAGE_KEY);
    if (raw === lastRaw) return memoryMap;
    lastRaw = raw;
    if (!raw) {
      memoryMap = {};
      return memoryMap;
    }
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const next: Record<string, boolean> = {};
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof val === 'boolean') next[key] = val;
      }
      memoryMap = next;
      return memoryMap;
    }
    memoryMap = {};
    return memoryMap;
  } catch {
    return memoryMap;
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

function attachStorageSync(): void {
  if (stopStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  const onStorage = (event: StorageEvent) => {
    if (event.key !== SIDEBAR_TREE_STORAGE_KEY && event.key !== null) return;
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    storageWriteFailed = false;
    readMap();
    notify();
  };
  window.addEventListener('storage', onStorage);
  stopStorageListener = () => {
    window.removeEventListener('storage', onStorage);
    stopStorageListener = null;
  };
}

export function subscribeSidebarTree(listener: () => void): () => void {
  listeners.add(listener);
  attachStorageSync();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopStorageListener?.();
  };
}

export function getSidebarTreeExpanded(treeId: string, defaultExpanded = true): boolean {
  const map = readMap();
  return Object.hasOwn(map, treeId) ? Boolean(map[treeId]) : defaultExpanded;
}

export function setSidebarTreeExpanded(treeId: string, expanded: boolean): void {
  const next = { ...readMap(), [treeId]: expanded };
  memoryMap = next;
  const serialized = JSON.stringify(next);
  const store = localStorageOrNull();
  if (store) {
    try {
      store.setItem(SIDEBAR_TREE_STORAGE_KEY, serialized);
      lastRaw = serialized;
      storageWriteFailed = false;
    } catch {
      storageWriteFailed = true;
    }
  }
  notify();
}

export function useSidebarTreeExpanded(
  treeId: string,
  defaultExpanded = true,
): readonly [boolean, (expanded: boolean) => void] {
  const getSnapshot = useCallback(
    () => getSidebarTreeExpanded(treeId, defaultExpanded),
    [treeId, defaultExpanded],
  );
  const getServerSnapshot = useCallback(() => defaultExpanded, [defaultExpanded]);
  const expanded = useSyncExternalStore(subscribeSidebarTree, getSnapshot, getServerSnapshot);
  const update = useCallback(
    (next: boolean) => {
      setSidebarTreeExpanded(treeId, next);
    },
    [treeId],
  );
  return [expanded, update] as const;
}

export interface AppSidebarTreeProps {
  treeId: string;
  defaultExpanded?: boolean;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  toggleLabel: string;
  toggleTestId?: string;
  listTestId?: string;
  listId?: string;
  trigger: ReactNode;
  children?: ReactNode;
  collapsible?: boolean;
  chevronClassName?: string;
  listClassName?: string;
}

export function AppSidebarTree({
  treeId,
  defaultExpanded = true,
  expanded: controlledExpanded,
  onExpandedChange,
  toggleLabel,
  toggleTestId,
  listTestId,
  listId,
  trigger,
  children,
  collapsible = true,
  chevronClassName,
  listClassName,
}: AppSidebarTreeProps) {
  const generatedId = useId();
  const resolvedListId = listId ?? `${generatedId}-tree`;
  const [storedExpanded, setStoredExpanded] = useSidebarTreeExpanded(treeId, defaultExpanded);
  const isExpanded = controlledExpanded ?? storedExpanded;
  const handleOpenChange = (next: boolean) => {
    if (onExpandedChange) onExpandedChange(next);
    else setStoredExpanded(next);
  };

  if (!collapsible) {
    return <div className="flex items-center gap-0.5">{trigger}</div>;
  }

  return (
    <Collapsible open={isExpanded} onOpenChange={handleOpenChange} render={<div className="contents" />}>
      <div className="flex items-center gap-0.5">
        {trigger}
        <CollapsibleTrigger
          aria-expanded={isExpanded}
          aria-controls={isExpanded && children ? resolvedListId : undefined}
          aria-label={toggleLabel}
          data-testid={toggleTestId}
          className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:size-6 md:min-h-0 md:min-w-0"
        >
          <NavIcon
            name="chevronRight"
            className={cn(
              'size-3.5 motion-safe:transition-transform motion-safe:duration-(--dur-med) motion-safe:ease-(--ease-out-expo)',
              isExpanded && 'rotate-90',
              chevronClassName,
            )}
          />
        </CollapsibleTrigger>
      </div>
      {children ? (
        <CollapsibleContent
          id={resolvedListId}
          keepMounted={false}
          render={(renderProps, state) => (
            <ul {...renderProps} inert={!state.open ? true : undefined} data-testid={listTestId} />
          )}
          className={cn(
            'mt-0.5 ml-4 flex flex-col gap-0.5 border-l border-sidebar-border pl-2',
            listClassName,
          )}
        >
          {children}
        </CollapsibleContent>
      ) : null}
    </Collapsible>
  );
}
