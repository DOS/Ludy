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
import { clientForOrg, errorMessage, orglessClient, queryClient } from '../lib/api.ts';
import { isValidOAuthState, takeOAuthAttempt } from '../lib/oauth.ts';

type CallbackState =
  | { kind: 'finish'; slug: string; state: string; code: string }
  | { kind: 'recover'; state: string; code: string }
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
  if (!code) return { kind: 'lost' };
  if (!slug) {
    return isValidOAuthState(state) ? { kind: 'recover', state, code } : { kind: 'lost' };
  }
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
      if (!validProvider) throw new Error('Invalid mailbox provider');
      return clientForOrg(c.slug).crm.repMailbox.finishOAuth({
        provider: validProvider,
        state: c.state,
        code: c.code,
      });
    },
    onSuccess: () => void queryClient.invalidateQueries(),
  });
  const recover = useMutation({
    mutationFn: (c: Extract<CallbackState, { kind: 'recover' }>) => {
      if (!validProvider) throw new Error('Invalid mailbox provider');
      return orglessClient.channels.oauthResolveAttempt({
        provider: validProvider === 'gmail' ? 'rep_mailbox_gmail' : 'rep_mailbox_outlook',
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
        code: c.code,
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
  const backLink = slug ? (
    <Link
      to="/$slug/settings/sales"
      params={{ slug }}
      hash="rep-mailbox"
      className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline"
    >
      {t('oauthBack')}
    </Link>
  ) : (
    <Link to="/" className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline">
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
          <div role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-muted-foreground">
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
