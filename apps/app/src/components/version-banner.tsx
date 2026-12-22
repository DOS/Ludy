// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { BUILD, VERSION_MIN_GAP_MS, VERSION_POLL_MS, fetchServerBuild, isStaleBuild } from '../lib/build-version.ts';

// "Please reload" when the API runs another build than this bundle (#2261). Only a bundle with a build id asks, so the
// kernel-served app never does; the check is one small public request every few minutes and when the tab comes back.
export function VersionBanner() {
  const t = useTranslations('common');
  const [stale, setStale] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (BUILD === '') return;
    let last = 0;
    const check = async () => {
      last = Date.now();
      const server = await fetchServerBuild();
      // A rollback or a finished rollout that makes the two builds match again clears the bar; an unreadable answer leaves it.
      if (server !== null) {
        const nextStale = isStaleBuild(BUILD, server);
        setStale(nextStale);
        if (!nextStale) setDismissed(false);
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), VERSION_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - last >= VERSION_MIN_GAP_MS) void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  if (!stale || dismissed) return null;
  // Render as a fixed bottom-right floating overlay with dismiss so an async /version mismatch never shifts the app shell or blocks top-bar controls (zero CLS, #11741).
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="version-banner"
      className="fixed right-4 bottom-4 z-50 flex max-w-[calc(100vw-2rem)] flex-wrap items-center justify-center gap-2 rounded-xl border border-primary/20 bg-primary px-4 py-2 text-sm text-primary-foreground shadow-lg print:hidden"
    >
      <span>{t('newVersion')}</span>
      <Button
        size="sm"
        variant="secondary"
        className="min-h-11 md:min-h-8"
        onClick={() => window.location.reload()}
      >
        {t('newVersionReload')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="min-h-11 text-primary-foreground hover:bg-primary-foreground/15 hover:text-primary-foreground md:min-h-8"
        onClick={() => setDismissed(true)}
      >
        {t('close')}
      </Button>
    </div>
  );
}
