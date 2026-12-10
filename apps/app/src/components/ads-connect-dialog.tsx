// SPDX-License-Identifier: AGPL-3.0-only
// Buffer/Hootsuite-style Ads Connect Dialog (#7073): Step 1 shows a clean platform icon-card grid
// (Meta Ads, Google Ads, TikTok Ads, LinkedIn Ads, X Ads, Sandbox) and Step 2 renders the focused single-platform connection form.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { ADS_SANDBOX_CURRENCIES, type LegalEntity } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { PlatformBrandIcon } from './platform-brand-icon.tsx';
import { ErrorText, Field, focusFirstInvalid, useFieldErrors } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { keyFor, type KeyHolder } from '../lib/ads.ts';
import { useAdOAuthStart } from '../lib/ads-oauth.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

export type AdConnectPlatform = 'meta' | 'google' | 'tiktok' | 'linkedin' | 'x' | 'sandbox';
type SandboxCurrency = (typeof ADS_SANDBOX_CURRENCIES)[number];

const H2 = 'text-base font-semibold text-foreground';
const refreshAccounts = () => queryClient.invalidateQueries({ queryKey: orpc.ads.accounts.key() });

export function AdPlatformBadge({ platform, size = 'md' }: { platform: AdConnectPlatform; size?: 'sm' | 'md' }) {
  return <PlatformBrandIcon provider={platform} size={size} />;
}

// Connecting a test ad account: owners and admins only; shown where the deployment offers the sandbox ad platform.
export function ConnectSandboxForm({
  entities,
  onConnected,
  onCancel,
  quiet = false,
  inDialog = false,
}: {
  entities: readonly LegalEntity[];
  onConnected: (adAccountId: string) => void;
  onCancel?: (() => void) | undefined;
  quiet?: boolean | undefined;
  inDialog?: boolean | undefined;
}) {
  const t = useTranslations('ads');
  const common = useTranslations('common');
  const headingId = useId();
  const [name, setName] = useState('');
  const [currency, setCurrency] = useState<SandboxCurrency>('VND');
  const [entityId, setEntityId] = useState('');
  const fields = useFieldErrors<'name'>(() => (name.trim() ? null : t('nameNeeded')));
  const attempt = useRef<KeyHolder | null>(null);
  const several = entities.length > 1;
  const chosenEntity = entityId || (entities.find((e) => e.isDefault) ?? entities[0])?.id || '';
  const connect = useMutation(
    orpc.ads.connectSandbox.mutationOptions({
      onSuccess: async (done) => {
        attempt.current = null;
        setName('');
        fields.reset();
        await refreshAccounts();
        toast(t('connectedToast'));
        onConnected(done.adAccountId);
      },
    }),
  );
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['name'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    const input = { displayName: name.trim(), currency, ...(several && chosenEntity ? { legalEntityId: chosenEntity } : {}) };
    attempt.current = keyFor(attempt.current, JSON.stringify(input));
    connect.mutate({ ...input, idempotencyKey: attempt.current.key });
  };
  return (
    <form className="space-y-3" onSubmit={submit} aria-labelledby={headingId} noValidate>
      <h2 id={headingId} className={inDialog ? 'sr-only' : H2}>
        {t('connectTitle')}
      </h2>
      <p className="text-sm text-muted-foreground">{t('testNote')}</p>
      <div className={inDialog ? 'space-y-3' : 'flex flex-wrap items-start gap-3'}>
        <Field label={t('connectName')} error={fields.of('name')} className={inDialog ? 'w-full' : 'min-w-56 flex-1'}>
          {(control) => (
            <Input
              {...control}
              maxLength={200}
              placeholder={t('connectNamePlaceholder')}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                fields.edit('name');
              }}
              onBlur={(e) => fields.blur('name', e.target.value)}
            />
          )}
        </Field>
        <Field label={t('connectCurrency')} className={inDialog ? 'w-full' : 'w-52'}>
          {(control) => (
            <NativeSelect {...control} className="w-full" value={currency} onChange={(e) => setCurrency(e.target.value as SandboxCurrency)}>
              {ADS_SANDBOX_CURRENCIES.map((c) => (
                <NativeSelectOption key={c} value={c}>
                  {t(`currencies.${c}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </Field>
        {several && (
          <Field label={t('connectEntity')} className={inDialog ? 'w-full' : 'w-52'}>
            {(control) => (
              <NativeSelect {...control} className="w-full" value={chosenEntity} onChange={(e) => setEntityId(e.target.value)}>
                {entities.map((e) => (
                  <NativeSelectOption key={e.id} value={e.id}>
                    {e.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button loading={connect.isPending} type="submit" size="lg" className={cn(TOUCH_BUTTON, inDialog && 'w-full')} variant={quiet ? 'outline' : 'default'}>
          {t('connect')}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" size="lg" className={TOUCH_BUTTON} onClick={onCancel} disabled={connect.isPending}>
            {common('cancel')}
          </Button>
        )}
      </div>
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </form>
  );
}

// Connecting a Meta ad account (#2218): Meta's sign-in dialog runs in this tab and returns to the callback screen.
export function ConnectMeta({
  slug,
  another = false,
  reconnect = false,
  quiet = false,
  inDialog = false,
}: {
  slug: string;
  another?: boolean | undefined;
  reconnect?: boolean | undefined;
  quiet?: boolean | undefined;
  inDialog?: boolean | undefined;
}) {
  const t = useTranslations('ads');
  const headingId = useId();
  const start = useAdOAuthStart(slug, 'meta_ads');
  return (
    <div className="space-y-3" role="group" aria-labelledby={another || inDialog ? undefined : headingId}>
      {!another && !inDialog && (
        <h2 id={headingId} className={H2}>
          {t('connectMeta.title')}
        </h2>
      )}
      <p className="text-sm text-muted-foreground">{t('connectMeta.note')}</p>
      <p className="text-xs text-subtle-foreground">{t('connectMeta.expiry')}</p>
      <div>
        <Button
          loading={start.isPending}
          type="button"
          variant={another || quiet ? 'outline' : 'default'}
          size="lg"
          className={cn(TOUCH_BUTTON, inDialog && 'w-full')}
          onClick={() => start.mutate()}
        >
          {reconnect ? t('connectMeta.reconnect') : another ? t('connectMeta.another') : t('connectMeta.action')}
        </Button>
      </div>
      {start.error && <ErrorText>{errorMessage(start.error)}</ErrorText>}
    </div>
  );
}

// Connecting a Google Ads account (#2220): Google's sign-in dialog runs in this tab and returns to the callback screen.
export function ConnectGoogle({
  slug,
  another = false,
  reconnect = false,
  quiet = false,
  inDialog = false,
}: {
  slug: string;
  another?: boolean | undefined;
  reconnect?: boolean | undefined;
  quiet?: boolean | undefined;
  inDialog?: boolean | undefined;
}) {
  const t = useTranslations('ads');
  const headingId = useId();
  const start = useAdOAuthStart(slug, 'google_ads');
  return (
    <div className="space-y-3" role="group" aria-labelledby={another || inDialog ? undefined : headingId}>
      {!another && !inDialog && (
        <h2 id={headingId} className={H2}>
          {t('connectGoogle.title')}
        </h2>
      )}
      <p className="text-sm text-muted-foreground">{t('connectGoogle.note')}</p>
      <p className="text-xs text-subtle-foreground">{t('connectGoogle.expiry')}</p>
      <div>
        <Button
          loading={start.isPending}
          type="button"
          variant={another || quiet ? 'outline' : 'default'}
          size="lg"
          className={cn(TOUCH_BUTTON, inDialog && 'w-full')}
          onClick={() => start.mutate()}
        >
          {reconnect ? t('connectGoogle.reconnect') : another ? t('connectGoogle.another') : t('connectGoogle.action')}
        </Button>
      </div>
      {start.error && <ErrorText>{errorMessage(start.error)}</ErrorText>}
    </div>
  );
}

// Connecting a LinkedIn Ads account (#7926): LinkedIn's sign-in dialog runs in this tab and returns to the callback screen.
export function ConnectLinkedIn({
  slug,
  another = false,
  reconnect = false,
  quiet = false,
  inDialog = false,
}: {
  slug: string;
  another?: boolean | undefined;
  reconnect?: boolean | undefined;
  quiet?: boolean | undefined;
  inDialog?: boolean | undefined;
}) {
  const t = useTranslations('ads');
  const headingId = useId();
  const start = useAdOAuthStart(slug, 'linkedin_ads');
  return (
    <div className="space-y-3" role="group" aria-labelledby={another || inDialog ? undefined : headingId}>
      {!another && !inDialog && (
        <h2 id={headingId} className={H2}>
          {t('connectLinkedIn.title')}
        </h2>
      )}
      <p className="text-sm text-muted-foreground">{t('connectLinkedIn.note')}</p>
      <p className="text-xs text-subtle-foreground">{t('connectLinkedIn.expiry')}</p>
      <div>
        <Button
          loading={start.isPending}
          type="button"
          variant={another || quiet ? 'outline' : 'default'}
          size="lg"
          className={cn(TOUCH_BUTTON, inDialog && 'w-full')}
          onClick={() => start.mutate()}
        >
          {reconnect ? t('connectLinkedIn.reconnect') : another ? t('connectLinkedIn.another') : t('connectLinkedIn.action')}
        </Button>
      </div>
      {start.error && <ErrorText>{errorMessage(start.error)}</ErrorText>}
    </div>
  );
}

// Connecting a TikTok Ads account (#7924): TikTok Business Portal sign-in runs in this tab and returns to the callback screen.
export function ConnectTikTok({
  slug,
  another = false,
  reconnect = false,
  quiet = false,
  inDialog = false,
}: {
  slug: string;
  another?: boolean | undefined;
  reconnect?: boolean | undefined;
  quiet?: boolean | undefined;
  inDialog?: boolean | undefined;
}) {
  const t = useTranslations('ads');
  const headingId = useId();
  const start = useAdOAuthStart(slug, 'tiktok_ads');
  return (
    <div className="space-y-3" role="group" aria-labelledby={another || inDialog ? undefined : headingId}>
      {!another && !inDialog && (
        <h2 id={headingId} className={H2}>
          {t('connectTikTok.title')}
        </h2>
      )}
      <p className="text-sm text-muted-foreground">{t('connectTikTok.note')}</p>
      <p className="text-xs text-subtle-foreground">{t('connectTikTok.expiry')}</p>
      <div>
        <Button
          loading={start.isPending}
          type="button"
          variant={another || quiet ? 'outline' : 'default'}
          size="lg"
          className={cn(TOUCH_BUTTON, inDialog && 'w-full')}
          onClick={() => start.mutate()}
        >
          {reconnect ? t('connectTikTok.reconnect') : another ? t('connectTikTok.another') : t('connectTikTok.action')}
        </Button>
      </div>
      {start.error && <ErrorText>{errorMessage(start.error)}</ErrorText>}
    </div>
  );
}

// Connecting an X Ads account (#7925): X's OAuth 2.0 PKCE dialog runs in this tab and returns to the callback screen.
export function ConnectX({
  slug,
  another = false,
  reconnect = false,
  quiet = false,
  inDialog = false,
}: {
  slug: string;
  another?: boolean | undefined;
  reconnect?: boolean | undefined;
  quiet?: boolean | undefined;
  inDialog?: boolean | undefined;
}) {
  const t = useTranslations('ads');
  const headingId = useId();
  const start = useAdOAuthStart(slug, 'x_ads');
  return (
    <div className="space-y-3" role="group" aria-labelledby={another || inDialog ? undefined : headingId}>
      {!another && !inDialog && (
        <h2 id={headingId} className={H2}>
          {t('connectX.title')}
        </h2>
      )}
      <p className="text-sm text-muted-foreground">{t('connectX.note')}</p>
      <p className="text-xs text-subtle-foreground">{t('connectX.expiry')}</p>
      <div>
        <Button
          loading={start.isPending}
          type="button"
          variant={another || quiet ? 'outline' : 'default'}
          size="lg"
          className={cn(TOUCH_BUTTON, inDialog && 'w-full')}
          onClick={() => start.mutate()}
        >
          {reconnect ? t('connectX.reconnect') : another ? t('connectX.another') : t('connectX.action')}
        </Button>
      </div>
      {start.error && <ErrorText>{errorMessage(start.error)}</ErrorText>}
    </div>
  );
}

export function AdsConnectDialog({
  open,
  onOpenChange,
  sandbox,
  meta,
  google,
  tiktok,
  linkedin,
  x,
  entities,
  onConnected,
  another = false,
  initialPlatform = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sandbox: boolean;
  meta?: { slug: string } | undefined;
  google?: { slug: string } | undefined;
  tiktok?: { slug: string } | undefined;
  linkedin?: { slug: string } | undefined;
  x?: { slug: string } | undefined;
  entities: readonly LegalEntity[];
  onConnected: (adAccountId: string) => void;
  another?: boolean | undefined;
  initialPlatform?: AdConnectPlatform | null | undefined;
}) {
  const t = useTranslations('ads');
  const common = useTranslations('common');
  const [selected, setSelected] = useState<AdConnectPlatform | null>(initialPlatform);

  useEffect(() => {
    if (!open) {
      setSelected(null);
      return;
    }
    setSelected(initialPlatform);
  }, [open, initialPlatform]);

  const platforms: AdConnectPlatform[] = [];
  if (meta) platforms.push('meta');
  if (google) platforms.push('google');
  if (tiktok) platforms.push('tiktok');
  if (linkedin) platforms.push('linkedin');
  if (x) platforms.push('x');
  if (sandbox) platforms.push('sandbox');

  const handleConnected = (adAccountId: string) => {
    onOpenChange(false);
    onConnected(adAccountId);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={common('close')} className="sm:max-w-lg" data-testid="ads-connect-dialog">
        {selected === null ? (
          <>
            <DialogHeader>
              <DialogTitle>{t('connectDialog.title')}</DialogTitle>
              <DialogDescription>{t('connectDialog.subtitle')}</DialogDescription>
            </DialogHeader>
            {platforms.length === 0 ? (
              <p className="text-sm text-muted-foreground" role="status">
                {t('noPlatform')}
              </p>
            ) : (
              <div
                className={cn(
                  'grid gap-2.5',
                  platforms.length === 1
                    ? 'grid-cols-1'
                    : platforms.length === 2 || platforms.length === 4
                      ? 'grid-cols-1 sm:grid-cols-2'
                      : platforms.length === 3
                        ? 'grid-cols-1 sm:grid-cols-3'
                        : 'grid-cols-1 sm:grid-cols-2 md:grid-cols-3',
                )}
              >
                {platforms.map((platform) => (
                  <button
                    key={platform}
                    type="button"
                    data-testid={`ads-connect-platform-${platform}`}
                    onClick={() => setSelected(platform)}
                    className="flex min-h-24 flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-card p-3 text-center transition-colors hover:border-primary/40 hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                  >
                    <AdPlatformBadge platform={platform} />
                    <span className="text-sm font-medium text-foreground">{t(`connectDialog.platforms.${platform}.name`)}</span>
                    <span className="line-clamp-2 text-xs text-muted-foreground">{t(`connectDialog.platforms.${platform}.tagline`)}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="space-y-4">
            <DialogHeader>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" className="-ml-2 max-md:min-h-11" onClick={() => setSelected(null)}>
                  <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M10 3.5L5.5 8l4.5 4.5" />
                  </svg>
                  <span>{t('connectDialog.back')}</span>
                </Button>
              </div>
              <div className="flex items-center gap-3 pt-1">
                <AdPlatformBadge platform={selected} />
                <div>
                  <DialogTitle>{t(`connectDialog.platforms.${selected}.name`)}</DialogTitle>
                  <DialogDescription>{t(`connectDialog.platforms.${selected}.tagline`)}</DialogDescription>
                </div>
              </div>
            </DialogHeader>
            {selected === 'meta' && meta && <ConnectMeta slug={meta.slug} another={another} inDialog />}
            {selected === 'google' && google && <ConnectGoogle slug={google.slug} another={another} inDialog />}
            {selected === 'tiktok' && tiktok && <ConnectTikTok slug={tiktok.slug} another={another} inDialog />}
            {selected === 'linkedin' && linkedin && <ConnectLinkedIn slug={linkedin.slug} another={another} inDialog />}
            {selected === 'x' && x && <ConnectX slug={x.slug} another={another} inDialog />}
            {selected === 'sandbox' && sandbox && <ConnectSandboxForm entities={entities} onConnected={handleConnected} inDialog />}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
