// SPDX-License-Identifier: AGPL-3.0-only
// OAuth callback route for CRM Wave J4 (#13111) sales rep mailbox sync (/crm/mailbox/oauth/:provider/callback).
// Extracts the code and state once, strips the query string from history immediately, restores the originating
// org slug from sessionStorage, and finishes the OAuth handshake via crm.repMailbox.finishOAuth.
import { useMutation } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { RepMailboxProvider } from '@ludy/kernel-contract';
import { Card } from '@ludy/ui/components/card';
import { ErrorText, ScreenTitle, Spinner } from '../components/ui.tsx';
import { client, errorMessage, queryClient, setCurrentOrg } from '../lib/api.ts';
import { takeOAuthAttempt } from '../lib/oauth.ts';

type CallbackState =
  | { kind: 'finish'; slug: string; state: string; code: string }
  | { kind: 'cancelled'; slug: string | null }
  | { kind: 'lost' };

function readMailboxCallback(): CallbackState {
  const params = new URLSearchParams(window.location.search);
  window.history.replaceState(null, '', window.location.pathname);
  const state = params.get('state') ?? '';
  const slug = state ? takeOAuthAttempt(state) : null;
  if (params.get('error')) {
    return { kind: 'cancelled', slug };
  }
  const code = params.get('code');
  if (!slug || !code) return { kind: 'lost' };
  return { kind: 'finish', slug, state, code };
}

function isRepMailboxProvider(value: string | undefined): value is RepMailboxProvider {
  return value === 'gmail' || value === 'outlook';
}

export function RepMailboxOAuthCallbackPage() {
  const { provider } = useParams({ strict: false }) as { provider?: string };
  const validProvider = isRepMailboxProvider(provider) ? provider : null;
  const t = useTranslations('repMailbox');
  const readRef = useRef<CallbackState | null>(null);
  const [callback, setCallback] = useState<CallbackState | null>(null);

  useEffect(() => {
    readRef.current ??= validProvider ? readMailboxCallback() : { kind: 'lost' };
    setCallback(readRef.current);
  }, [validProvider]);

  const started = useRef(false);
  const finish = useMutation({
    mutationFn: (c: Extract<CallbackState, { kind: 'finish' }>) => {
      if (!validProvider) throw new Error('Invalid mailbox provider');
      setCurrentOrg(c.slug);
      return client.crm.repMailbox.finishOAuth({
        provider: validProvider,
        state: c.state,
        code: c.code,
      });
    },
    onSuccess: () => void queryClient.invalidateQueries(),
  });

  useEffect(() => {
    if (callback?.kind !== 'finish' || started.current) return;
    started.current = true;
    finish.mutate(callback);
  }, [callback, finish]);

  const slug = !callback || callback.kind === 'lost' ? null : callback.slug;
  const busy = !callback || (callback.kind === 'finish' && (finish.isPending || finish.isIdle));
  const backLink = slug ? (
    <Link
      to="/$slug/settings/sales"
      params={{ slug }}
      hash="rep-mailbox"
      className="text-sm font-medium text-primary hover:underline"
    >
      {t('oauthBack')}
    </Link>
  ) : (
    <Link to="/" className="text-sm font-medium text-primary hover:underline">
      {t('oauthBack')}
    </Link>
  );

  return (
    <main className="flex min-h-full items-center justify-center bg-background px-4">
      <Card className="block w-full max-w-md space-y-4 p-6">
        <ScreenTitle name={t('oauthTitle')} />
        <h1 className="text-lg font-semibold text-foreground">{t('oauthTitle')}</h1>
        {callback?.kind === 'cancelled' && (
          <p className="text-sm text-muted-foreground">{t('oauthCancelled')}</p>
        )}
        {callback?.kind === 'lost' && <ErrorText>{t('oauthLost')}</ErrorText>}
        {busy && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> {t('oauthFinishing')}
          </div>
        )}
        {finish.data && (
          <p className="text-sm text-foreground" data-testid="rep-mailbox-oauth-connected">
            {t('oauthConnected', { email: finish.data.mailboxEmail })}
          </p>
        )}
        {finish.error && <ErrorText>{errorMessage(finish.error)}</ErrorText>}
        {!busy && backLink}
      </Card>
    </main>
  );
}
