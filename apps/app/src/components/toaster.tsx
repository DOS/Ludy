// Where toasts show (#1384): bottom right, above the phone's safe area, newest last. A result toast leaves on its own,
// an error one stays until closed. A toast's action (an undo, #2003) is a button in the toast, in the tab order; the
// toast waits while it is hovered or focused.
//
// Screen readers (#2026): a live region filled in the moment it is inserted is often not read, so the list itself is
// the one polite status region, always mounted (empty and out of the way when there is nothing to say), not atomic,
// and each new toast is an addition read once, without the older ones. The newest toast with an action also says that
// F8 reaches it. F8 moves the focus to the newest toast's first button; when the toast that holds the focus goes (its
// action ran, it was closed, or a newer one pushed it out), the focus goes back to where it came from, or else to the
// page's main region, unless the action already moved it elsewhere.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'use-intl';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { currentToasts, dismissToast, isToastShortcut, pauseToast, resumeToast, runToastAction, subscribeToasts, TOAST_SHORTCUT, type Toast } from '../lib/toast.ts';

export const TOAST_EXIT_MS = 180;

interface ToastEntry {
  item: Toast;
  closing: boolean;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function Toaster() {
  const t = useTranslations('common');
  const toasts = useSyncExternalStore(subscribeToasts, currentToasts, currentToasts);
  const list = useRef<HTMLDivElement>(null);
  // The toast that holds the focus, and the element the focus came from.
  const focused = useRef<number | null>(null);
  const cameFrom = useRef<HTMLElement | null>(null);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const [prevToasts, setPrevToasts] = useState<readonly Toast[]>(toasts);
  const [entries, setEntries] = useState<readonly ToastEntry[]>(() =>
    toasts.map((item) => ({ item, closing: false })),
  );

  if (toasts !== prevToasts) {
    setPrevToasts(toasts);
    const reducedMotion = prefersReducedMotion();
    const nextMap = new Map(toasts.map((item) => [item.id, item]));
    const seen = new Set<number>();
    const merged: ToastEntry[] = [];

    for (const entry of entries) {
      const active = nextMap.get(entry.item.id);
      if (active) {
        merged.push({ item: active, closing: false });
        seen.add(active.id);
      } else if (!reducedMotion) {
        merged.push(entry.closing ? entry : { item: entry.item, closing: true });
        seen.add(entry.item.id);
      }
    }
    for (const item of toasts) {
      if (!seen.has(item.id)) {
        merged.push({ item, closing: false });
      }
    }
    setEntries(merged);
  }

  useEffect(() => {
    const closingIds = new Set(entries.filter((entry) => entry.closing).map((entry) => entry.item.id));
    for (const [id, handle] of timers.current) {
      if (!closingIds.has(id)) {
        clearTimeout(handle);
        timers.current.delete(id);
      }
    }
    for (const id of closingIds) {
      if (timers.current.has(id)) continue;
      const handle = setTimeout(() => {
        timers.current.delete(id);
        setEntries((current) => current.filter((entry) => !(entry.closing && entry.item.id === id)));
      }, TOAST_EXIT_MS);
      timers.current.set(id, handle);
    }
  }, [entries]);

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const handle of map.values()) clearTimeout(handle);
      map.clear();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isToastShortcut(event)) return;
      const liveToasts = list.current?.querySelectorAll<HTMLElement>('[data-toast]');
      const newest = liveToasts?.[liveToasts.length - 1]?.querySelector<HTMLElement>('button');
      if (!newest) return;
      event.preventDefault();
      newest.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The focused toast is gone: give the focus back, unless its action already moved it elsewhere (a dialog, a page).
  useLayoutEffect(() => {
    if (focused.current === null || toasts.some((item) => item.id === focused.current)) return;
    focused.current = null;
    const back = cameFrom.current;
    cameFrom.current = null;
    const now = document.activeElement;
    if (now && now !== document.body && !list.current?.contains(now)) return;
    if (back?.isConnected) back.focus({ preventScroll: true });
    // Gone, disabled or hidden since: the main region instead.
    if (document.activeElement !== back) document.querySelector<HTMLElement>('main')?.focus({ preventScroll: true });
  }, [toasts]);

  const newestLiveId = toasts[toasts.length - 1]?.id ?? null;

  return (
    <div
      ref={list}
      role="status"
      // role="status" implies atomic: a new toast would make the whole list be read again, older ones included.
      aria-atomic="false"
      aria-relevant="additions"
      aria-label={t('toasts')}
      className="pointer-events-none fixed right-0 bottom-0 z-[60] flex w-full max-w-sm flex-col gap-2 pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-4"
    >
      {entries.map(({ item, closing }) => (
        <div
          key={item.id}
          {...(closing ? { 'data-closing': '', 'data-toast-closing': item.id } : { 'data-toast': item.id })}
          aria-hidden={closing || undefined}
          onMouseEnter={() => {
            if (!closing) pauseToast(item.id);
          }}
          onMouseLeave={(e) => {
            if (!closing && !e.currentTarget.contains(document.activeElement)) resumeToast(item.id);
          }}
          onFocus={(e) => {
            if (closing) return;
            pauseToast(item.id);
            const from = e.relatedTarget as HTMLElement | null;
            if (!list.current?.contains(from)) cameFrom.current = from;
            focused.current = item.id;
          }}
          onBlur={(e) => {
            if (closing) return;
            // A toast taken away while it holds the focus keeps focused.current: the layout effect gives the focus back.
            if (!currentToasts().some((x) => x.id === item.id)) return;
            const to = e.relatedTarget as Node | null;
            if (e.currentTarget.contains(to)) return;
            if (!list.current?.contains(to)) {
              focused.current = null;
              cameFrom.current = null;
            }
            if (!e.currentTarget.matches(':hover')) resumeToast(item.id);
          }}
          className={cn(
            'flex items-start gap-3 rounded-lg border bg-popover px-4 py-3 text-sm text-popover-foreground shadow-sm [--tw-inset-shadow:var(--specular-top)]',
            closing
              ? 'pointer-events-none motion-safe:animate-out motion-safe:fade-out-0 motion-safe:slide-out-to-bottom-2 motion-safe:duration-[180ms] motion-safe:ease-(--ease-out-expo) motion-safe:fill-mode-forwards'
              : 'pointer-events-auto',
            item.tone === 'error' && 'border-destructive/40',
          )}
        >
          <span className={cn('min-w-0 flex-1', item.tone === 'error' && 'text-destructive')}>
            {item.message}
            {/* F8 reaches the newest toast only, so only it says so. */}
            {!closing && item.action && item.id === newestLiveId && (
              <span className="sr-only"> {t('toastShortcut', { key: TOAST_SHORTCUT, action: item.action.label })}</span>
            )}
          </span>
          {item.action && (
            <button
              type="button"
              disabled={closing}
              tabIndex={closing ? -1 : undefined}
              onClick={() => runToastAction(item.id)}
              aria-keyshortcuts={closing ? undefined : TOAST_SHORTCUT}
              className="ludy-tactile -my-1 shrink-0 rounded px-2 py-1 font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-safe:active:scale-[0.97]"
            >
              {item.action.label}
            </button>
          )}
          <button
            type="button"
            disabled={closing}
            tabIndex={closing ? -1 : undefined}
            onClick={() => dismissToast(item.id)}
            aria-label={t('close')}
            className="ludy-tactile -m-1 grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-safe:active:scale-95"
          >
            <NavIcon name="close" />
          </button>
        </div>
      ))}
    </div>
  );
}
