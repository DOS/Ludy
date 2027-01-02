// SPDX-License-Identifier: AGPL-3.0-only
// Root error boundary for the SPA (#13280, #13412).
// Renders a dedicated, actionable screen for `ACCOUNT_NOT_ALLOWED` (showing the rejected email read from the local
// JWT claims without ever logging or displaying raw tokens, plus OAuth switch-account guidance and a loop-free sign-out
// action) and preserves crash-recovery cache cleanup for generic unhandled errors.
import { Alert } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { LocaleSwitcher } from '../i18n/provider.tsx';
import { errorMessage, queryClient } from '../lib/api.ts';
import { accessToken, getConfig, type PublicConfig } from '../lib/auth.ts';
import {
  CHUNK_RELOAD_FALLBACK_MS,
  canTryChunkReload,
  isChunkLoadError,
  isChunkReloadPending,
  tryChunkReloadOnce,
} from '../lib/chunk-reload.ts';
import { isAccountNotAllowed } from '../lib/errors.ts';
import {
  emailFromAccessToken,
  isPostLogoutRedirectPending,
  markOauthAccountNotAllowed,
} from '../lib/oauth-login.ts';
import { wipeQueryCache } from '../lib/query-cache-idb.ts';
import { signOut } from '../lib/session-actions.ts';
import { DesktopDragStrip } from './desktop-drag-strip.tsx';
import { Logo, ScreenTitle } from './ui.tsx';

export interface AppErrorPageProps {
  error: unknown;
  // Optional overrides for unit tests; omitted by the router in production.
  initialEmail?: string | null;
  readAccessToken?: () => Promise<string | null>;
  readConfig?: () => Pick<PublicConfig, 'signIn' | 'oauthSignIn'> | null;
  performSignOut?: () => Promise<void>;
  performReload?: () => void;
  navigateToLogin?: () => void;
  canAttemptChunkReload?: (() => boolean) | undefined;
  tryChunkReload?: (() => boolean) | undefined;
  chunkReloadFallbackMs?: number | undefined;
}

function safeReadConfig(
  readConfig?: () => Pick<PublicConfig, 'signIn' | 'oauthSignIn'> | null,
): Pick<PublicConfig, 'signIn' | 'oauthSignIn'> | null {
  try {
    return readConfig ? readConfig() : getConfig();
  } catch {
    return null;
  }
}

export function AppErrorPage({
  error,
  initialEmail,
  readAccessToken,
  readConfig,
  performSignOut,
  performReload,
  navigateToLogin,
  canAttemptChunkReload,
  tryChunkReload,
  chunkReloadFallbackMs,
}: AppErrorPageProps) {
  const root = useTranslations();
  const t = useTranslations('common');
  const accountNotAllowed = isAccountNotAllowed(error);
  const chunkError = isChunkLoadError(error);
  const [chunkReloadSuppressed, setChunkReloadSuppressed] = useState<boolean>(() => {
    if (!chunkError) return false;
    if (isChunkReloadPending()) return true;
    const canAttempt = canAttemptChunkReload ?? canTryChunkReload;
    return canAttempt();
  });
  const suppressForChunkReload = chunkError && chunkReloadSuppressed;
  const [rejectedEmail, setRejectedEmail] = useState<string | null>(initialEmail ?? null);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    if (!chunkError) return;
    let shouldWaitForUnload = isChunkReloadPending();
    if (!shouldWaitForUnload) {
      // Reload silently once per 30s on committed navigation or lazy render chunk failures (#14198).
      // Background intent preloads are not routed here, so hovering a link never wipes unsaved form work.
      const attempt = tryChunkReload ?? tryChunkReloadOnce;
      shouldWaitForUnload = attempt();
      setChunkReloadSuppressed(shouldWaitForUnload);
    }
    if (!shouldWaitForUnload) return;
    // If reload is cancelled (for example the user chose "Stay" on a beforeunload prompt during a recording),
    // reveal the recovery screen after a short settle delay instead of leaving the app blank forever.
    const fallbackMs = chunkReloadFallbackMs ?? CHUNK_RELOAD_FALLBACK_MS;
    if (fallbackMs <= 0) return;
    const timer = setTimeout(() => {
      setChunkReloadSuppressed(false);
    }, fallbackMs);
    return () => {
      clearTimeout(timer);
    };
  }, [chunkError, tryChunkReload, chunkReloadFallbackMs]);

  useEffect(() => {
    if (suppressForChunkReload) return;
    // Clear persisted IndexedDB cache locally (broadcast: false) on unhandled root errors so a stale
    // cached payload shape cannot trap the user in a reload crash loop without disrupting other healthy tabs (#13280).
    void wipeQueryCache({ reason: 'manual', broadcast: false });
  }, [suppressForChunkReload]);

  useEffect(() => {
    if (!accountNotAllowed || initialEmail !== undefined) return;
    let active = true;
    const load = readAccessToken ?? accessToken;
    void load()
      .then((token) => {
        if (active) setRejectedEmail(emailFromAccessToken(token));
      })
      .catch(() => {
        if (active) setRejectedEmail(null);
      });
    return () => {
      active = false;
    };
  }, [accountNotAllowed, initialEmail, readAccessToken]);

  const handleReload = () => {
    if (performReload) {
      performReload();
      return;
    }
    void wipeQueryCache({ reason: 'manual', queryClient, broadcast: false }).finally(() =>
      window.location.reload(),
    );
  };

  const handleSignOut = () => {
    if (signingOut) return;
    setSigningOut(true);
    if (accountNotAllowed) {
      markOauthAccountNotAllowed();
    }
    const runSignOut = performSignOut ?? (() => signOut());
    const goLogin = navigateToLogin ?? (() => window.location.assign('/login'));
    void runSignOut()
      .then(() => {
        if (!isPostLogoutRedirectPending()) goLogin();
      })
      .catch(() => {
        setSigningOut(false);
      });
  };

  if (suppressForChunkReload) {
    return null;
  }

  if (accountNotAllowed) {
    const cfg = safeReadConfig(readConfig);
    const isOauth = cfg?.signIn === 'oauth';
    const providerName = cfg?.oauthSignIn?.name ?? null;
    const oauthHelp = isOauth
      ? providerName
        ? t('accountNotAllowedOauthHelp', { provider: providerName })
        : t('accountNotAllowedOauthGenericHelp')
      : null;

    return (
      <main className="flex min-h-full items-center justify-center bg-background px-4 py-12">
        <DesktopDragStrip />
        <Card className="relative block w-full max-w-md p-6 text-left">
          <div className="flex items-center justify-between gap-2">
            <Logo />
            <LocaleSwitcher />
          </div>
          <ScreenTitle name={t('accountNotAllowedTitle')} />
          <h1 className="mt-6 text-lg font-semibold text-foreground">{t('accountNotAllowedTitle')}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{root('kernelErrors.codes.ACCOUNT_NOT_ALLOWED')}</p>
          {rejectedEmail && (
            <div className="mt-4 rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">
              <div className="text-xs text-muted-foreground">{t('accountNotAllowedEmailLabel')}</div>
              <div className="mt-0.5 break-all font-medium text-foreground">{rejectedEmail}</div>
            </div>
          )}
          {oauthHelp && (
            <Alert role="status" className="mt-4 text-sm text-foreground">
              {oauthHelp}
            </Alert>
          )}
          <div className="mt-6 flex flex-wrap gap-2">
            <Button size="lg" className="min-h-11" disabled={signingOut} onClick={handleSignOut}>
              {signingOut ? t('processing') : t('signOut')}
            </Button>
            <Button variant="outline" size="lg" className="min-h-11" disabled={signingOut} onClick={handleReload}>
              {t('reload')}
            </Button>
          </div>
        </Card>
      </main>
    );
  }

  return (
    <main className="flex min-h-full items-center justify-center bg-background px-4">
      <DesktopDragStrip />
      <div className="max-w-md text-center">
        <ScreenTitle name={t('error')} />
        <h1 className="text-lg font-semibold text-foreground">{t('error')}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{error instanceof Error ? errorMessage(error) : t('unknownError')}</p>
        <div className="mt-6 flex justify-center gap-2">
          <Button variant="outline" size="lg" className="min-h-11" disabled={signingOut} onClick={handleReload}>
            {t('reload')}
          </Button>
          <Button variant="ghost" size="lg" className="min-h-11" disabled={signingOut} onClick={handleSignOut}>
            {signingOut ? t('processing') : t('signOut')}
          </Button>
        </div>
      </div>
    </main>
  );
}
