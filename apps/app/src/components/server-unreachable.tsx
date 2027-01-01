// SPDX-License-Identifier: AGPL-3.0-only
// Shown when the app cannot start because /api/config does not answer, such as while the server restarts (#14108).
// While the tab is visible it checks the server by itself a bounded number of times (about a minute when the server fails fast),
// and reloads once the server is back.
import { Button } from '@ludy/ui/components/button';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { serverHasConfig } from '../lib/auth.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import { DesktopDragStrip } from './desktop-drag-strip.tsx';
import { Logo } from './logo.tsx';

export const RECONNECT_INTERVAL_MS = 5_000;
export const RECONNECT_MAX_ATTEMPTS = 12;

export function ServerUnreachable({ reload = () => window.location.reload() }: { reload?: () => void }) {
  const t = useTranslations('common');
  const visible = useDocumentVisible();
  // Automatic checks that failed since this screen opened, or since the last manual retry.
  const [attempts, setAttempts] = useState(0);
  const [checking, setChecking] = useState(false);
  const manualProbe = useRef<AbortController | null>(null);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    if (checking || !visible || attempts >= RECONNECT_MAX_ATTEMPTS) return;
    let active = true;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void serverHasConfig(controller).then((back) => {
        if (!active) return;
        if (back) reloadRef.current();
        else setAttempts((n) => n + 1);
      });
    }, RECONNECT_INTERVAL_MS);
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [attempts, checking, visible]);

  useEffect(
    () => () => {
      const probe = manualProbe.current;
      manualProbe.current = null;
      probe?.abort();
    },
    [],
  );

  // The button stays enabled during a check, so keyboard focus is not lost; a second press meanwhile does nothing.
  const retryNow = async () => {
    if (manualProbe.current) return;
    const controller = new AbortController();
    manualProbe.current = controller;
    setChecking(true);
    const back = await serverHasConfig(controller);
    if (manualProbe.current !== controller) return;
    if (back) {
      reloadRef.current();
      return;
    }
    manualProbe.current = null;
    setAttempts(0);
    setChecking(false);
  };

  const status = checking ? 'serverChecking' : attempts >= RECONNECT_MAX_ATTEMPTS ? 'serverRetryStopped' : 'serverReconnecting';
  return (
    <main className="flex min-h-full items-center justify-center bg-background px-4">
      <DesktopDragStrip />
      <div className="max-w-md text-center">
        <Logo />
        <h1 className="mt-6 text-lg font-semibold text-foreground">{t('serverUnreachable')}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{t('serverUnreachableHint')}</p>
        <div className="mt-6 flex justify-center">
          <Button variant="outline" size="lg" type="button" className="min-h-11 px-4" onClick={() => void retryNow()}>
            {t('serverRetryNow')}
          </Button>
        </div>
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          {t(status)}
        </p>
      </div>
    </main>
  );
}
