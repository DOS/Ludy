// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated SPA callback for Open Banking OAuth providers (GoCardless Bank Account Data, Wave 26-2 #12947).
// Extracts the CSRF state nonce from the URL, immediately cleans the address bar, restores the org slug from
// sessionStorage, and completes the connection via authenticated oRPC.
import { useMutation } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Card } from '@ludy/ui/components/card';
import { ErrorText, ScreenTitle, Spinner } from '../components/ui.tsx';
import { clientForOrg, errorMessage, orglessClient, queryClient } from '../lib/api.ts';
import { isValidOAuthState, takeOAuthAttempt } from '../lib/oauth.ts';

type CallbackState =
  | { kind: 'finish'; slug: string; state: string }
  | { kind: 'recover'; state: string }
  | { kind: 'cancelled'; slug: string | null }
  | { kind: 'lost' };

function readBankFeedCallback(provider: string): CallbackState {
  const params = new URLSearchParams(window.location.search);
  window.history.replaceState(null, '', window.location.pathname);
  const state = params.get('state') || params.get('ref') || '';
  const slug = state ? takeOAuthAttempt(state) : null;
  if (params.get('error')) return { kind: 'cancelled', slug };
  if (!state) return { kind: 'lost' };
  if (!slug) {
    return provider === 'bank_gocardless' && isValidOAuthState(state) ? { kind: 'recover', state } : { kind: 'lost' };
  }
  return { kind: 'finish', slug, state };
}

export function BankFeedOAuthCallbackPage() {
  const { provider } = useParams({ strict: false }) as { provider: string };
  const t = useTranslations('bankFeeds');
  const read = useRef<CallbackState | null>(null);
  const [callback, setCallback] = useState<CallbackState | null>(null);
  useEffect(() => {
    read.current ??= readBankFeedCallback(provider);
    setCallback(read.current);
  }, [provider]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const started = useRef(false);
  const finish = useMutation({
    mutationFn: (c: Extract<CallbackState, { kind: 'finish' }>) => {
      if (provider !== 'bank_gocardless') {
        throw new Error('Unsupported bank feed OAuth provider');
      }
      return clientForOrg(c.slug).bankFeeds.gocardlessComplete({ state: c.state });
    },
    onSuccess: () => void queryClient.invalidateQueries(),
  });
  const recover = useMutation({
    mutationFn: (c: Extract<CallbackState, { kind: 'recover' }>) => {
      if (provider !== 'bank_gocardless') {
        throw new Error('Unsupported bank feed OAuth provider');
      }
      return orglessClient.channels.oauthResolveAttempt({
        provider: 'bank_gocardless',
        state: c.state,
      });
    },
    onSuccess: (res, c) => {
      if (!mountedRef.current) return;
      if (!res.orgSlug) {
        setCallback({ kind: 'lost' });
        return;
      }
      const next: Extract<CallbackState, { kind: 'finish' }> = {
        kind: 'finish',
        slug: res.orgSlug,
        state: c.state,
      };
      setCallback(next);
      finish.mutate(next);
    },
    onError: () => {
      if (!mountedRef.current) return;
      setCallback({ kind: 'lost' });
    },
  });

  useEffect(() => {
    if (!callback || started.current) return;
    if (callback.kind === 'finish') {
      started.current = true;
      finish.mutate(callback);
    } else if (callback.kind === 'recover') {
      started.current = true;
      recover.mutate(callback);
    }
  }, [callback, finish, recover]);

  const slug = !callback || callback.kind === 'lost' || callback.kind === 'recover' ? null : callback.slug;
  const busy =
    !callback ||
    callback.kind === 'recover' ||
    (callback.kind === 'finish' && (finish.isPending || finish.isIdle));
  const back = slug ? (
    <Link
      to="/$slug/settings/connections"
      params={{ slug }}
      hash="integrations"
      className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
    >
      {t('oauth.back')}
    </Link>
  ) : (
    <Link
      to="/"
      className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
    >
      {t('oauth.back')}
    </Link>
  );

  return (
    <main className="flex min-h-full items-center justify-center bg-background px-4">
      <Card className="block w-full max-w-md space-y-4 p-6">
        <ScreenTitle name={t('oauth.title')} />
        <h1 className="text-lg font-semibold text-foreground">{t('oauth.title')}</h1>
        {callback?.kind === 'cancelled' && <p className="text-sm text-muted-foreground">{t('oauth.cancelled')}</p>}
        {callback?.kind === 'lost' && <ErrorText>{t('oauth.lost')}</ErrorText>}
        {busy && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> {t('oauth.finishing')}
          </div>
        )}
        {finish.data && <p className="text-sm text-foreground">{t('oauth.connected')}</p>}
        {finish.error && <ErrorText>{errorMessage(finish.error)}</ErrorText>}
        {!busy && back}
      </Card>
    </main>
  );
}
