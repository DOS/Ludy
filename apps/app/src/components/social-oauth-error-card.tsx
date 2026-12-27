// SPDX-License-Identifier: AGPL-3.0-only
// Structured, sanitized OAuth callback error card (#13206): surfaces the safe error category, sanitized error code,
// and direct vs OAuth Hub callback URI remediation hints without leaking tokens, secrets, or internal hostnames.
import { useTranslations } from 'use-intl';
import { oauthHubSlugForProvider, type OAuthCallbackError } from '../lib/oauth.ts';

const SAFE_PROVIDER_SEGMENT = /^[a-z0-9_]{1,32}$/;

export function OAuthCallbackErrorCard({ provider, error }: { provider: string; error: OAuthCallbackError }) {
  const t = useTranslations('social.oauthError');
  const safeProvider = SAFE_PROVIDER_SEGMENT.test(provider) ? provider : 'provider';
  const directPath = `/channels/oauth/${safeProvider}/callback`;
  const hubSlug = oauthHubSlugForProvider(safeProvider);
  const hubPath = hubSlug ? `/oauth/${hubSlug}/callback` : null;
  const showCallbackHint =
    error.category === 'redirect_uri_mismatch' || error.category === 'app_configuration' || error.category === 'unknown';

  return (
    <section
      role="alert"
      className="space-y-2.5 rounded-lg border border-destructive/40 bg-destructive/5 p-3.5 text-sm"
      data-testid="oauth-callback-error"
      data-error-category={error.category}
    >
      <p className="font-medium text-destructive">{t(`category.${error.category}.title`)}</p>
      <p className="text-foreground">{t(`category.${error.category}.body`)}</p>
      <p className="text-xs text-muted-foreground">
        {t('codeLabel')}:{' '}
        <code className="break-all rounded bg-muted px-1.5 py-0.5 font-mono text-foreground" data-testid="oauth-callback-error-code">
          {error.providerCode ? `${error.code} (${error.providerCode})` : error.code}
        </code>
      </p>
      {showCallbackHint && (
        <div className="space-y-1 border-t border-destructive/20 pt-2 text-xs text-muted-foreground" data-testid="oauth-callback-remediation">
          <p className="font-medium text-foreground">{t('remediationTitle')}</p>
          <p className="break-words">{t('remediationDirect', { appOrigin: 'APP_URL', path: directPath })}</p>
          {hubPath && <p className="break-words">{t('remediationHub', { hubOrigin: 'HUB_URL', hubPath, appOrigin: 'APP_URL', appPath: directPath })}</p>}
        </div>
      )}
    </section>
  );
}
