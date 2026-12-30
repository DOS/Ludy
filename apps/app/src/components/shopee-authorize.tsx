// SPDX-License-Identifier: AGPL-3.0-only
// "Authorize" of a Shopee connection (#5471; PO decision of 2026-11-29: option B). Shopee's consent address has to be signed with the seller's partner key, and the API opens no credential, so the seller types the
// partner key again here and THIS BROWSER signs the address the API answered (apps/app lib/shopee-consent.ts). The key lives only in this component's state for the length of one click: it is never put in a
// request (the API call carries the connection's id and nothing else), a cache, a storage, a log or an address, and the field is cleared as soon as the address is signed, or has failed to be.
import { isImeComposing } from '../lib/ime.ts';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { rememberOAuthAttempt } from '../lib/oauth.ts';
import { shopeeConsentState, signShopeeConsentUrl } from '../lib/shopee-consent.ts';

export function ShopeeAuthorize({
  connectionId,
  orgSlug,
  again,
  highlight,
  onDirtyChange,
}: {
  connectionId: string;
  orgSlug: string;
  again: boolean;
  highlight: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = useTranslations('marketplaceConnections');
  const keyId = useId();
  const noteId = useId();
  const [open, setOpen] = useState(false);
  // The partner key as typed: state of this component only, cleared right after the address is signed.
  const [partnerKey, setPartnerKey] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Keyboard focus follows the form: the key field gets it when the form opens, and the Authorize button gets it back when the form closes.
  const openButton = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) openButton.current?.focus();
    wasOpen.current = open;
  }, [open]);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChangeRef.current?.(partnerKey !== '');
  }, [partnerKey]);
  useEffect(() => () => onDirtyChangeRef.current?.(false), []);
  // The mutation's variables stay in its cache: they hold the connection's id only.
  const start = useMutation(orpc.marketplace.connections.authorizeStart.mutationOptions());

  // Not a <form>: nothing is submitted or navigated by the browser's own form handling, so a password manager has no submission to offer to save.
  async function go() {
    if (busy || partnerKey === '') return;
    const typed = partnerKey;
    setBusy(true);
    setFailure(null);
    try {
      const { authorizeUrl, callbackOrigin } = await start.mutateAsync({ id: connectionId });
      // On APP_URL_ALIASES origins (e.g. app.ludy.so), authorizeStart still builds the Shopee redirect on canonical
      // APP_URL (e.g. app.ludy.vn) and bounces back on callback (#13595); verify against the server-supplied canonical origin.
      const origin = callbackOrigin ?? window.location.origin;
      const state = shopeeConsentState(authorizeUrl, origin);
      if (!state) throw new Error('SHOPEE_CONSENT_ADDRESS');
      const signed = await signShopeeConsentUrl({ address: authorizeUrl, origin, partnerKey: typed, nowSeconds: Math.floor(Date.now() / 1000) });
      // The org is remembered under the state (the page Shopee returns to has no org in its address), then the browser goes to Shopee.
      rememberOAuthAttempt(state, orgSlug);
      window.location.assign(signed);
    } catch (error) {
      const own = error instanceof Error ? error.message : '';
      setFailure(own === 'SHOPEE_CONSENT_CRYPTO' ? t('shopeeNoCrypto') : own.startsWith('SHOPEE_CONSENT_') ? t('shopeeConsentFailed') : errorMessage(error));
    } finally {
      setPartnerKey('');
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button ref={openButton} size="sm" variant={highlight ? 'default' : 'outline'} onClick={() => setOpen(true)}>
        {t(again ? 'authorizeAgain' : 'authorize')}
      </Button>
    );
  }
  return (
    <div role="group" aria-label={t('shopeeKeyLabel')} className="flex w-full flex-wrap items-end gap-2" data-testid="shopee-authorize">
      <div className="flex flex-col gap-1">
        <Label htmlFor={keyId} className="text-xs font-normal text-muted-foreground">
          {t('shopeeKeyLabel')}
        </Label>
        {/* data-1p-ignore, data-lpignore, data-bwignore and data-form-type are the usual attributes that ask password managers (1Password, LastPass, Bitwarden, others) not to fill or save this field. */}
        <Input
          id={keyId}
          className="min-w-48"
          maxLength={500}
          autoComplete="new-password"
          autoFocus
          type="password"
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          data-form-type="other"
          aria-describedby={noteId}
          value={partnerKey}
          onChange={(event) => setPartnerKey(event.target.value)}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              if (isImeComposing(event)) return;
              event.preventDefault();
              void go();
            }
          }}
        />
      </div>
      <Button type="button" size="sm" loading={busy} disabled={partnerKey === ''} onClick={() => void go()}>
        {t('shopeeContinue')}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={() => {
          setPartnerKey('');
          setFailure(null);
          setOpen(false);
        }}
      >
        {t('shopeeCancel')}
      </Button>
      <p id={noteId} className="w-full text-xs text-subtle-foreground">
        {t('shopeeKeyNote')}
      </p>
      {failure && <ErrorText>{failure}</ErrorText>}
    </div>
  );
}
