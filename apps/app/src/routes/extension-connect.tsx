// SPDX-License-Identifier: AGPL-3.0-only
// The sign-in page of the Ludy extension (/-/extension/connect, issue #2582, ADR-0047 point 10). The extension opens it in
// a browser window; the member, signed in as usual, chooses the org and says whether the extension may work with it. The
// extension never sees a password or a session: it gets a one-time code, which it trades for its own token.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ORG_HEADER, type ExtensionScopeId } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { UnifiedConnectShell } from '../components/unified-connect-shell.tsx';
import { ErrorText, Spinner } from '../components/ui.tsx';
import { apiFetch, errorMessage, orpc } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import {
  connectRedirect,
  filterScopesForModules,
  forgetConnect,
  forgetDesktopSignInOff,
  isDesktopSignInOffRequest,
  pendingConnect,
  pendingDesktopSignInOff,
  type ConnectRequest,
} from '../lib/extension-connect.ts';

// Which roles may connect a device: a viewer holds no feature's permission (the kernel refuses them as well).
const CONNECTORS = new Set(['owner', 'admin', 'member']);

// `initialSearch` is for tests; the router strips `window.location.search` in `beforeLoad` and persists pending state.
export function ExtensionConnectPage({ initialSearch }: { initialSearch?: string } = {}) {
  const t = useTranslations('extensionConnect');
  const cfg = getConfig();
  const desktopSignIn = cfg.desktopSignIn !== false;
  // Read once: the request was moved from the address bar to this tab's storage before sign-in.
  const read = useRef<{ request: ConnectRequest | null; desktopSignInOff: boolean } | undefined>(undefined);
  if (read.current === undefined) {
    const request = pendingConnect(cfg.extensionIds ?? [], Date.now(), {
      desktopSignIn,
      desktopCapture: Boolean(cfg.meetingsDesktopCapture),
    });
    const currentSearch = initialSearch ?? (typeof window !== 'undefined' ? window.location.search : '');
    const desktopSignInOff =
      !request &&
      (isDesktopSignInOffRequest(currentSearch, { desktopSignIn }) ||
        pendingDesktopSignInOff(Date.now(), { desktopSignIn }));
    read.current = { request, desktopSignInOff };
  }
  const { request, desktopSignInOff } = read.current;
  useEffect(() => {
    if (desktopSignInOff) forgetDesktopSignInOff();
  }, [desktopSignInOff]);
  const serverScopes = request ? filterScopesForModules(request.scopes, cfg.modules) : [];
  const needsModule = request !== null && request.scopes.length > 0 && serverScopes.length === 0;
  const me = useQuery({ ...orpc.me.get.queryOptions(), enabled: Boolean(request && !needsModule) });
  const [chosen, setChosen] = useState<string | null>(null);
  const orgs = (me.data?.orgs ?? []).filter((org) => CONNECTORS.has(org.role));
  const org = orgs.find((o) => o.slug === chosen) ?? (orgs.length === 1 ? orgs[0] : undefined);

  // Query the selected org's effective modules (ADR-0053) so disabling Meetings or Notes in one org narrows the grant
  // cleanly instead of failing /api/extension/authorize with 404.
  const orgApps = useQuery({
    queryKey: ['extension-connect-org-apps', org?.slug],
    enabled: Boolean(request && org && !needsModule),
    queryFn: async () => {
      const response = await apiFetch('/api/rpc/org/apps', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [ORG_HEADER]: org!.slug },
        body: JSON.stringify({ json: {} }),
      });
      const body = (await response.json()) as { json?: { apps?: Array<{ id: string; effective: boolean }> } };
      return (body.json?.apps ?? []).filter((a) => a.effective).map((a) => a.id);
    },
  });

  const effectiveScopes: ExtensionScopeId[] = orgApps.data
    ? filterScopesForModules(serverScopes, orgApps.data)
    : serverScopes;

  const approve = useMutation({
    mutationFn: async () => {
      // Sign-in-only desktop tokens may hold empty scopes; requests that asked for scopes need at least one effective scope.
      if (!request || !org || (effectiveScopes.length === 0 && (!desktop || request.scopes.length > 0))) throw new Error('no request');
      const response = await apiFetch('/api/extension/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [ORG_HEADER]: org.slug },
        body: JSON.stringify({
          extensionId: request.extensionId,
          codeChallenge: request.codeChallenge,
          codeChallengeMethod: 'S256',
          scopes: effectiveScopes,
          deviceName: request.deviceName || t('defaultDevice'),
        }),
      });
      const body = (await response.json()) as { code: string };
      return body.code;
    },
    onSuccess: (code) => {
      if (!request || !org) return;
      forgetConnect();
      window.location.assign(connectRedirect(request, { code, org: org.slug, orgName: org.name }));
    },
  });

  const deny = () => {
    if (!request) return;
    forgetConnect();
    window.location.assign(connectRedirect(request, { error: 'access_denied' }));
  };

  const desktop = request?.client === 'desktop' || desktopSignInOff;
  const noFeature = Boolean(request && org && orgApps.isSuccess && effectiveScopes.length === 0 && (!desktop || request.scopes.length > 0));
  const title = desktop ? t('desktop.title') : t('title');
  const intro =
    request && !needsModule && orgs.length > 0
      ? desktop
        ? t('desktop.intro', { device: request.deviceName || t('desktop.defaultDevice') })
        : t('intro', { device: request.deviceName || t('defaultDevice') })
      : undefined;
  return (
    <UnifiedConnectShell
      title={title}
      clientLabel={t(desktop ? 'clientBadge.desktop' : 'clientBadge.extension')}
      subtitle={intro}
      testId="extension-connect"
    >
      {!request && <ErrorText>{desktopSignInOff ? t('desktop.signInOff') : t('lost')}</ErrorText>}
      {request && needsModule && <ErrorText>{t('noFeature')}</ErrorText>}
      {request && !needsModule && me.isPending && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> {t('loading')}
        </div>
      )}
      {request && !needsModule && me.data && orgs.length === 0 && <ErrorText>{t('noOrg')}</ErrorText>}
      {request && !needsModule && orgs.length > 0 && (
        <>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-foreground">{t('chooseOrg')}</legend>
            {orgs.map((o) => (
              <label key={o.slug} className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-border p-3 text-sm text-foreground max-md:min-h-11">
                <input type="radio" name="org" value={o.slug} checked={org?.slug === o.slug} onChange={() => setChosen(o.slug)} />
                <span className="truncate font-medium">{o.name}</span>
              </label>
            ))}
          </fieldset>
          {org && <p className="text-sm font-medium text-foreground">{desktop ? t('desktop.allow', { org: org.name }) : t('allow', { org: org.name })}</p>}
          {noFeature ? (
            <ErrorText>{t('noFeature')}</ErrorText>
          ) : (
            <div className="space-y-3">
              <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
                {desktop && effectiveScopes.length === 0 && <li>{t('desktop.noFeatures')}</li>}
                {effectiveScopes.map((scope) => (
                  <li key={scope}>{t(`scopeShort.${scope}`)}</li>
                ))}
              </ul>
              <DisclosureCard title={t('scopeDetailsTitle')} data-testid="connect-scope-disclosure">
                <div className="space-y-2 text-xs text-muted-foreground">
                  {desktop ? (
                    <p>{t('desktop.deviceNote')}</p>
                  ) : (
                    <p className="break-all">{t('extensionId', { id: request.extensionId })}</p>
                  )}
                  <ul className="list-disc space-y-1.5 pl-4">
                    {effectiveScopes.map((scope) => (
                      <li key={scope}>{t(`scope.${scope}`)}</li>
                    ))}
                    <li>{desktop ? t('desktop.limits') : t('limits')}</li>
                    <li>{desktop ? t('desktop.revokeHint') : t('revokeHint')}</li>
                  </ul>
                </div>
              </DisclosureCard>
            </div>
          )}
          {orgApps.error && <ErrorText>{errorMessage(orgApps.error)}</ErrorText>}
          {approve.error && <ErrorText>{errorMessage(approve.error)}</ErrorText>}
          <div className="flex flex-wrap gap-2 pt-1">
            <Button size="lg" className="flex-1 max-md:min-h-11" loading={approve.isPending || (Boolean(org) && orgApps.isPending)} disabled={!org || orgApps.isPending || orgApps.isError || (effectiveScopes.length === 0 && (!desktop || request.scopes.length > 0))} onClick={() => approve.mutate()}>
              {t('approve')}
            </Button>
            <Button size="lg" variant="outline" className="max-md:min-h-11" disabled={approve.isPending} onClick={deny}>
              {t('deny')}
            </Button>
          </div>
        </>
      )}
    </UnifiedConnectShell>
  );
}
