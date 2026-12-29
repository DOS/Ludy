// SPDX-License-Identifier: AGPL-3.0-only
// Global offline/reconnected status bar (#13835): tracks `navigator.onLine` and browser
// `online`/`offline` events without causing layout shift. Uses semantic @ludy/ui tokens only.
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { cn } from '@ludy/ui/lib/utils';

export type NetworkBannerState = 'online' | 'offline' | 'back-online';

export const BACK_ONLINE_DISMISS_MS = 3000;

export function initialOnlineState(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

export interface OfflineBannerViewProps {
  state: NetworkBannerState;
}

/** Pure presentational banner exported separately for SSR unit tests. */
export function OfflineBannerView({ state }: OfflineBannerViewProps) {
  const t = useTranslations('nav.offlineBanner');
  if (state === 'online') return null;
  const offline = state === 'offline';

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="global-offline-banner"
      data-state={state}
      className="pointer-events-none fixed inset-x-0 top-16 z-40 flex justify-center px-3 md:top-12 print:hidden"
    >
      <div
        className={cn(
          'pointer-events-auto inline-flex max-w-md items-center gap-2 rounded-full border bg-background/95 px-3.5 py-1.5 text-xs font-medium text-foreground shadow-md backdrop-blur-sm',
          offline ? 'border-warning/60' : 'border-success/60',
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'size-2 shrink-0 rounded-full',
            offline ? 'bg-warning' : 'bg-success',
          )}
        />
        <span>{t(offline ? 'offline' : 'backOnline')}</span>
      </div>
    </div>
  );
}

/** Subscribes to window online/offline events and briefly confirms reconnection. */
export function OfflineBanner() {
  const [state, setState] = useState<NetworkBannerState>('online');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasOfflineRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;

    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const handleOffline = () => {
      clearTimer();
      wasOfflineRef.current = true;
      setState('offline');
    };

    const handleOnline = () => {
      clearTimer();
      if (!wasOfflineRef.current) {
        setState('online');
        return;
      }
      wasOfflineRef.current = false;
      setState('back-online');
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setState('online');
      }, BACK_ONLINE_DISMISS_MS);
    };

    if (!initialOnlineState()) {
      handleOffline();
    }

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      clearTimer();
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  return <OfflineBannerView state={state} />;
}
