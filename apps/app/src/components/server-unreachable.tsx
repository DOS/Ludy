// SPDX-License-Identifier: AGPL-3.0-only
// Shown when the app cannot start because /api/config does not answer, such as while the server restarts (#14108).
// It checks the server by itself for about a minute while the tab is visible, and reloads once the server is back.
import { Button } from '@ludy/ui/components/button';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { apiUrl } from '../lib/api-base.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import { Logo } from './logo.tsx';

export const RECONNECT_INTERVAL_MS = 5_000;
export const RECONNECT_MAX_ATTEMPTS = 12;
const PROBE_TIMEOUT_MS = 5_000;

// True when the server serves a config the app can start with. The body is read too: a proxy's 200 HTML page would
// otherwise reload the app straight back to this screen, over and over.
async function serverIsBack(controller: AbortController): Promise<boolean> {
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(apiUrl('/api/config'), { cache: 'no-store', signal: controller.signal });
    if (!response.ok) return false;
    await response.json();
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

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
      void serverIsBack(controller).then((back) => {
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
    const back = await serverIsBack(controller);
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
    <main className="flex min-h-screen items-center justify-center bg-background px-4">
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
