// SPDX-License-Identifier: AGPL-3.0-only
// Unified post-connect confirmation screen (/connect/done, #8612): shown after Ludy Desktop's local loopback callback
// redirects back to the configured Ludy App origin, so users never stay on a raw 127.0.0.1 page with a one-time code in the URL.
import { Link } from '@tanstack/react-router';
import { useEffect } from 'react';
import { useTranslations } from 'use-intl';
import { buttonVariants } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { UnifiedConnectShell } from '../components/unified-connect-shell.tsx';
import { CONNECT_DONE_PATH } from '../lib/extension-connect.ts';

export type ConnectDoneClient = 'desktop' | 'extension';
export type ConnectDoneStatus = 'ok' | 'denied';

export function parseConnectDoneParams(search: string): {
  client: ConnectDoneClient;
  status: ConnectDoneStatus;
} {
  const params = new URLSearchParams(search);
  const client: ConnectDoneClient = params.get('client') === 'extension' ? 'extension' : 'desktop';
  const status: ConnectDoneStatus = params.get('status') === 'denied' ? 'denied' : 'ok';
  return { client, status };
}

export function ConnectDonePage({ initialSearch }: { initialSearch?: string } = {}) {
  const t = useTranslations('connectDone');
  const rawSearch = initialSearch ?? (typeof window !== 'undefined' ? window.location.search : '');
  const { client, status } = parseConnectDoneParams(rawSearch);

  useEffect(() => {
    if (typeof window === 'undefined' || (!window.location.search && !window.location.hash)) return;
    const clean = `?client=${client}&status=${status}`;
    if (window.location.search !== clean || window.location.hash !== '') {
      window.history.replaceState(window.history.state, '', `${CONNECT_DONE_PATH}${clean}`);
    }
  }, [client, status]);

  const ok = status === 'ok';
  const title = ok ? t(`${client}.okTitle`) : t(`${client}.deniedTitle`);
  const description = ok ? t(`${client}.okDescription`) : t(`${client}.deniedDescription`);

  return (
    <UnifiedConnectShell
      title={title}
      clientLabel={t(`clientBadge.${client}`)}
      subtitle={description}
      testId="connect-done-page"
    >
      <div className="flex flex-col items-center gap-4 pt-1 text-center">
        <div
          className={
            ok
              ? 'flex size-12 items-center justify-center rounded-full bg-primary/10 text-primary'
              : 'flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground'
          }
          aria-hidden="true"
        >
          <ProjectIcon name={ok ? 'check' : 'alertTriangle'} className="size-6" />
        </div>
        <p className="text-xs text-subtle-foreground" data-testid="connect-done-hint">
          {t('closeTabHint')}
        </p>
        <div className="flex w-full justify-center pt-1">
          <Link to="/" className={buttonVariants({ variant: 'outline', size: 'sm' })} data-testid="connect-done-open-app">
            {t('openApp')}
          </Link>
        </div>
      </div>
    </UnifiedConnectShell>
  );
}
