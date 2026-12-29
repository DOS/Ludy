// SPDX-License-Identifier: AGPL-3.0-only
// Connect Channel Dialog (Buffer/Hootsuite 3-column icon modal + focused single-platform step) and
// empty-state ConnectPlatformGrid (Nuelink/Buffer 3-column grid) for /social/channels (#6957).
import { useMutation } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { FacebookHubPageCandidate, FacebookHubPagesResult } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { cn } from '@ludy/ui/lib/utils';
import { ChannelAvatar } from './channel-avatar.tsx';
import { PlatformBrandIcon } from './platform-brand-icon.tsx';
import { ErrorText } from './ui.tsx';
import { client, errorMessage, queryClient } from '../lib/api.ts';
import { providerName } from '../lib/social.ts';
import {
  INBOX_OPT_IN_PROVIDERS,
  needsFocusedStep,
  orderVietnamFirst,
  type ConnectPlatformId,
  type ManualPlatformId,
  type OAuthProvider,
} from '../lib/social-connect.ts';

export { needsFocusedStep, orderVietnamFirst, type ConnectPlatformId, type ManualPlatformId, type OAuthProvider };

export type ConnectPrefill = {
  blueskyHandle?: string;
  whatsappPhoneNumberId?: string;
  mastodonInstance?: string;
  wordpressSite?: string;
};

export type EnabledPlatforms = {
  readyOAuth: readonly OAuthProvider[];
  unavailableOAuth: readonly string[];
  bluesky: boolean;
  mastodon: boolean;
  wordpress: boolean;
  telegram: boolean;
  whatsapp: boolean;
  discord: boolean;
  sandbox: boolean;
};

const TAGLINE_KEYS = [
  'facebook_page',
  'zalo_oa',
  'instagram',
  'threads',
  'whatsapp',
  'telegram',
  'linkedin',
  'linkedin_page',
  'youtube',
  'tiktok',
  'x',
  'google_business',
  'pinterest',
  'bluesky',
  'mastodon',
  'wordpress',
  'discord',
  'sandbox',
] as const;

type TaglineKey = (typeof TAGLINE_KEYS)[number];
const TAGLINE_KEY_SET: ReadonlySet<string> = new Set(TAGLINE_KEYS);

export function PlatformBadge({ provider, size = 'md' }: { provider: string; size?: 'sm' | 'md' }) {
  return <PlatformBrandIcon provider={provider} size={size} />;
}

function platformLists(enabled: EnabledPlatforms): { primary: ConnectPlatformId[]; other: ManualPlatformId[] } {
  const primary: ConnectPlatformId[] = [...orderVietnamFirst(enabled.readyOAuth)];
  if (enabled.whatsapp) primary.push('whatsapp');
  if (enabled.telegram) primary.push('telegram');
  const other: ManualPlatformId[] = [];
  if (enabled.bluesky) other.push('bluesky');
  if (enabled.mastodon) other.push('mastodon');
  if (enabled.wordpress) other.push('wordpress');
  if (enabled.discord) other.push('discord');
  if (enabled.sandbox) other.push('sandbox');
  return { primary, other };
}

// Nuelink/Buffer-style 3-column grid shown directly on /social/channels when 0 channels are connected.
export function ConnectPlatformGrid({
  enabled,
  isAdmin,
  oauthPending,
  onPick,
}: {
  enabled: EnabledPlatforms;
  isAdmin: boolean;
  oauthPending: boolean;
  onPick: (platform: ConnectPlatformId) => void;
}) {
  const t = useTranslations('social');
  const [showOther, setShowOther] = useState(false);
  const { primary, other } = platformLists(enabled);
  const taglineOf = (p: string) => (TAGLINE_KEY_SET.has(p) ? t(`connect.taglines.${p as TaglineKey}`) : '');

  if (!isAdmin) {
    return (
      <Card className="block p-5">
        <p className="text-sm font-medium text-foreground">{t('noChannelsTitle')}</p>
        <p className="mt-1 text-sm text-muted-foreground">{t('adminsConnect')}</p>
      </Card>
    );
  }

  if (primary.length === 0 && other.length === 0) {
    return (
      <Card className="block space-y-3 p-5">
        <p className="text-sm text-muted-foreground">{t('nothingToConnect')}</p>
        {enabled.unavailableOAuth.length > 0 && <UnavailablePlatforms unavailable={enabled.unavailableOAuth} oauth={enabled.readyOAuth} />}
      </Card>
    );
  }

  return (
    <div className="space-y-4" data-testid="connect-platform-grid">
      {primary.length > 0 && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {primary.map((p) => (
            <Card key={p} className="flex flex-col justify-between gap-4 p-4">
              <div className="flex items-center gap-3">
                <PlatformBadge provider={p} />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">{providerName(p)}</p>
                  <p className="truncate text-xs text-muted-foreground">{taglineOf(p)}</p>
                </div>
              </div>
              <Button variant="outline" size="sm" className="w-full max-md:min-h-11" disabled={oauthPending} onClick={() => onPick(p)}>
                {t('connect.connectBtn')}
              </Button>
            </Card>
          ))}
        </div>
      )}

      {other.length > 0 ? (
        <div className="space-y-3">
          <button
            type="button"
            aria-expanded={showOther}
            data-testid="connect-other-platforms-toggle"
            onClick={() => setShowOther((v) => !v)}
            className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <span>{t('connect.otherPlatformsToggle')}</span>
            <svg aria-hidden="true" viewBox="0 0 16 16" className={cn('size-4 transition-transform', showOther && 'rotate-180')} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 6l4 4 4-4" />
            </svg>
          </button>
          {showOther && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {other.map((p) => (
                  <Card key={p} className="flex flex-col justify-between gap-4 p-4">
                    <div className="flex items-center gap-3">
                      <PlatformBadge provider={p} />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">{providerName(p)}</p>
                        <p className="truncate text-xs text-muted-foreground">{taglineOf(p)}</p>
                      </div>
                    </div>
                    <Button variant="outline" size="sm" className="w-full max-md:min-h-11" onClick={() => onPick(p)}>
                      {t('connect.connectBtn')}
                    </Button>
                  </Card>
                ))}
              </div>
              {enabled.unavailableOAuth.length > 0 && <UnavailablePlatformsList unavailable={enabled.unavailableOAuth} oauth={enabled.readyOAuth} />}
            </div>
          )}
        </div>
      ) : (
        enabled.unavailableOAuth.length > 0 && <UnavailablePlatforms unavailable={enabled.unavailableOAuth} oauth={enabled.readyOAuth} />
      )}
    </div>
  );
}

function UnavailablePlatformsList({ unavailable, oauth }: { unavailable: readonly string[]; oauth: readonly OAuthProvider[] }) {
  const t = useTranslations('social');
  return (
    <div className="rounded-lg border border-border/70 bg-muted/30 p-3 text-muted-foreground" data-testid="connect-unavailable-platforms">
      <p className="text-xs text-subtle-foreground">{t('otherPlatformsHint')}</p>
      <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-xs">
        {unavailable.map((p) => (
          <li key={p}>{providerName(p)}</li>
        ))}
      </ul>
      {!oauth.includes('google_business') && <p className="mt-1.5 text-xs text-subtle-foreground">{t('gbpSetupHint')}</p>}
    </div>
  );
}

function UnavailablePlatforms({ unavailable, oauth }: { unavailable: readonly string[]; oauth: readonly OAuthProvider[] }) {
  const t = useTranslations('social');
  return (
    <DisclosureCard title={t('otherPlatforms')} className="text-muted-foreground">
      <ul className="list-disc space-y-0.5 pl-5">
        {unavailable.map((p) => (
          <li key={p}>{providerName(p)}</li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-subtle-foreground">{t('otherPlatformsHint')}</p>
      {!oauth.includes('google_business') && <p className="mt-1 text-xs text-subtle-foreground">{t('gbpSetupHint')}</p>}
    </DisclosureCard>
  );
}

// Buffer/Hootsuite-style Connect Channel Dialog: Step 1 is a crisp 3-column icon tile grid;
// Step 2 is a focused single-platform view (Inbox opt-in or manual credentials).
export function SocialConnectDialog({
  open,
  onOpenChange,
  initialPlatform,
  prefill,
  enabled,
  oauthPending,
  oauthError,
  onStartOAuth,
  fbHubPages,
  fbHubPending,
  fbHubActiveId,
  fbHubNotice,
  fbHubError,
  onFbHubConnect,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialPlatform: ConnectPlatformId | null;
  prefill?: ConnectPrefill | undefined;
  enabled: EnabledPlatforms;
  oauthPending: boolean;
  oauthError: unknown;
  onStartOAuth: (provider: OAuthProvider, comments?: boolean) => void;
  fbHubPages?: FacebookHubPagesResult | undefined;
  fbHubPending?: boolean | undefined;
  fbHubActiveId?: string | null | undefined;
  fbHubNotice?: { message: string; comments: boolean } | null | undefined;
  fbHubError?: unknown;
  onFbHubConnect?: ((page: FacebookHubPageCandidate, requireComments: boolean) => void) | undefined;
}) {
  const t = useTranslations('social');
  const tCommon = useTranslations('common');
  const [selected, setSelected] = useState<ConnectPlatformId | null>(initialPlatform);
  const [showOther, setShowOther] = useState(false);
  const [inboxOptIn, setInboxOptIn] = useState(true);

  const [sandboxName, setSandboxName] = useState('');
  const [bsky, setBsky] = useState({ handle: '', appPassword: '' });
  const [mdn, setMdn] = useState({ instance: '', accessToken: '' });
  const [wp, setWp] = useState({ site: '', username: '', appPassword: '' });
  const [tg, setTg] = useState({ botToken: '', channel: '' });
  const [wa, setWa] = useState({ accessToken: '', phoneNumberId: '', wabaId: '' });
  const [webhookUrl, setWebhookUrl] = useState('');

  const finish = () => {
    void queryClient.invalidateQueries();
    onOpenChange(false);
  };

  const connectSandbox = useMutation({
    mutationFn: () => client.channels.connectSandbox({ displayName: sandboxName.trim(), key: crypto.randomUUID() }),
    onSuccess: () => {
      setSandboxName('');
      finish();
    },
  });
  const connectBluesky = useMutation({
    mutationFn: () => client.channels.connectBluesky({ handle: bsky.handle.trim(), appPassword: bsky.appPassword.trim() }),
    onSuccess: () => {
      setBsky({ handle: '', appPassword: '' });
      finish();
    },
  });
  const connectMastodon = useMutation({
    mutationFn: () => client.channels.connectMastodon({ instance: mdn.instance.trim(), accessToken: mdn.accessToken.trim() }),
    onSuccess: () => {
      setMdn({ instance: '', accessToken: '' });
      finish();
    },
  });
  const connectWordPress = useMutation({
    mutationFn: () => client.channels.connectWordPress({ site: wp.site.trim(), username: wp.username.trim(), appPassword: wp.appPassword.trim() }),
    onSuccess: () => {
      setWp({ site: '', username: '', appPassword: '' });
      finish();
    },
  });
  const connectTelegram = useMutation({
    mutationFn: () => client.channels.connectTelegram({ botToken: tg.botToken.trim(), channel: tg.channel.trim() }),
    onSuccess: () => {
      setTg({ botToken: '', channel: '' });
      finish();
    },
  });
  const connectWhatsApp = useMutation({
    mutationFn: () => client.channels.connectWhatsApp({ accessToken: wa.accessToken.trim(), phoneNumberId: wa.phoneNumberId.trim(), wabaId: wa.wabaId.trim() }),
    onSuccess: () => {
      setWa({ accessToken: '', phoneNumberId: '', wabaId: '' });
      finish();
    },
  });
  const connectDiscord = useMutation({
    mutationFn: () => client.channels.connectDiscord({ webhookUrl: webhookUrl.trim() }),
    onSuccess: () => {
      setWebhookUrl('');
      finish();
    },
  });

  const resetMutations = () => {
    connectSandbox.reset();
    connectBluesky.reset();
    connectMastodon.reset();
    connectWordPress.reset();
    connectTelegram.reset();
    connectWhatsApp.reset();
    connectDiscord.reset();
  };

  useEffect(() => {
    setSandboxName('');
    setTg({ botToken: '', channel: '' });
    setWebhookUrl('');
    setBsky({ handle: open ? (prefill?.blueskyHandle ?? '') : '', appPassword: '' });
    setWa({ accessToken: '', phoneNumberId: open ? (prefill?.whatsappPhoneNumberId ?? '') : '', wabaId: '' });
    setMdn({ instance: open ? (prefill?.mastodonInstance ?? '') : '', accessToken: '' });
    setWp({ site: open ? (prefill?.wordpressSite ?? '') : '', username: '', appPassword: '' });
    setShowOther(false);
    connectSandbox.reset();
    connectBluesky.reset();
    connectMastodon.reset();
    connectWordPress.reset();
    connectTelegram.reset();
    connectWhatsApp.reset();
    connectDiscord.reset();
    if (!open) return;
    setSelected(initialPlatform);
    setInboxOptIn(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mutation .reset() handles are stable in TanStack Query
  }, [open, initialPlatform, prefill]);

  const { primary, other } = platformLists(enabled);
  const taglineOf = (p: string) => (TAGLINE_KEY_SET.has(p) ? t(`connect.taglines.${p as TaglineKey}`) : '');

  const handleTileClick = (platform: ConnectPlatformId) => {
    if (!needsFocusedStep(platform, enabled.readyOAuth)) {
      onStartOAuth(platform as OAuthProvider);
      return;
    }
    setInboxOptIn(true);
    setSelected(platform);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={tCommon('close')} className="sm:max-w-xl" data-testid="connect-dialog">
        {selected === null ? (
          <>
            <DialogHeader>
              <DialogTitle>{t('connect.dialogTitle')}</DialogTitle>
              <DialogDescription>{t('connect.dialogSubtitle')}</DialogDescription>
            </DialogHeader>
            {primary.length === 0 && other.length === 0 ? (
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">{t('nothingToConnect')}</p>
                {enabled.unavailableOAuth.length > 0 && <UnavailablePlatforms unavailable={enabled.unavailableOAuth} oauth={enabled.readyOAuth} />}
              </div>
            ) : (
              <div className="space-y-4">
                {primary.length > 0 && (
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                    {primary.map((p) => (
                      <button
                        key={p}
                        type="button"
                        disabled={oauthPending}
                        onClick={() => handleTileClick(p)}
                        className="flex min-h-24 flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-card p-3 text-center transition-colors hover:border-primary/40 hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50"
                      >
                        <PlatformBadge provider={p} />
                        <span className="text-sm font-medium text-foreground">{providerName(p)}</span>
                        <span className="line-clamp-1 text-xs text-muted-foreground">{taglineOf(p)}</span>
                      </button>
                    ))}
                  </div>
                )}

                {other.length > 0 ? (
                  <div className="space-y-2.5 border-t border-border pt-3">
                    <button
                      type="button"
                      aria-expanded={showOther}
                      data-testid="connect-other-platforms-toggle"
                      onClick={() => setShowOther((v) => !v)}
                      className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                    >
                      <span>{t('connect.otherPlatformsToggle')}</span>
                      <svg aria-hidden="true" viewBox="0 0 16 16" className={cn('size-4 transition-transform', showOther && 'rotate-180')} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M4 6l4 4 4-4" />
                      </svg>
                    </button>
                    {showOther && (
                      <div className="space-y-3">
                        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                          {other.map((p) => (
                            <button
                              key={p}
                              type="button"
                              onClick={() => handleTileClick(p)}
                              className="flex min-h-24 flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-card p-3 text-center transition-colors hover:border-primary/40 hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                            >
                              <PlatformBadge provider={p} />
                              <span className="text-sm font-medium text-foreground">{providerName(p)}</span>
                              <span className="line-clamp-1 text-xs text-muted-foreground">{taglineOf(p)}</span>
                            </button>
                          ))}
                        </div>
                        {enabled.unavailableOAuth.length > 0 && <UnavailablePlatformsList unavailable={enabled.unavailableOAuth} oauth={enabled.readyOAuth} />}
                      </div>
                    )}
                  </div>
                ) : (
                  enabled.unavailableOAuth.length > 0 && <UnavailablePlatforms unavailable={enabled.unavailableOAuth} oauth={enabled.readyOAuth} />
                )}
              </div>
            )}
            {oauthError ? <ErrorText>{errorMessage(oauthError)}</ErrorText> : null}
          </>
        ) : (
          <div className="space-y-4">
            <DialogHeader>
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="-ml-2 max-md:min-h-11"
                  onClick={() => {
                    resetMutations();
                    setSelected(null);
                  }}
                >
                  <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M10 3.5L5.5 8l4.5 4.5" />
                  </svg>
                  <span>{t('connect.back')}</span>
                </Button>
              </div>
              <div className="flex items-center gap-3 pt-1">
                <PlatformBadge provider={selected} />
                <div>
                  <DialogTitle>{providerName(selected)}</DialogTitle>
                  <DialogDescription>{taglineOf(selected)}</DialogDescription>
                </div>
              </div>
            </DialogHeader>

            {INBOX_OPT_IN_PROVIDERS.has(selected) && (
              <div className="space-y-4">
                {selected === 'facebook_page' && fbHubPages?.available && onFbHubConnect && (() => {
                  const quickPages = fbHubPages.pages.filter((p) => p.status !== 'connected');
                  if (quickPages.length === 0) return null;
                  return (
                    <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3" data-testid="connect-dialog-fb-hub-pages">
                      <p className="text-xs font-semibold text-foreground">{t('fbHub.dialogTitle')}</p>
                      <div className="max-h-56 space-y-2 overflow-y-auto pr-0.5">
                        {quickPages.map((page) => {
                          const isThisPending = Boolean(fbHubPending) && fbHubActiveId === page.externalAccountId;
                          const isReconnect = page.status === 'expired' || page.status === 'error';
                          return (
                            <div
                              key={page.externalAccountId}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2"
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
                                <ChannelAvatar name={page.displayName} provider="facebook_page" size="sm" />
                                <div className="min-w-0">
                                  <p className="truncate text-sm font-medium text-foreground">{page.displayName}</p>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge variant={isReconnect ? 'warning' : 'secondary'}>
                                      {t(
                                        page.status === 'expired'
                                          ? 'fbHub.statusExpired'
                                          : page.status === 'error'
                                            ? 'fbHub.statusError'
                                            : 'fbHub.statusDisconnected',
                                      )}
                                    </Badge>
                                    <span className="text-xs text-subtle-foreground">
                                      {t(page.hasCommentsScope ? 'fbHub.hasInbox' : 'fbHub.publishOnly')}
                                    </span>
                                  </div>
                                </div>
                              </div>
                              <Button
                                type="button"
                                size="sm"
                                className="shrink-0 max-md:min-h-11"
                                disabled={Boolean(fbHubPending) || oauthPending}
                                onClick={() => onFbHubConnect(page, inboxOptIn)}
                                data-testid={`connect-dialog-fb-hub-btn-${page.externalAccountId}`}
                              >
                                {isThisPending ? t('fbHub.connecting') : t(isReconnect ? 'fbHub.reconnect' : 'fbHub.connect')}
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
                {selected === 'facebook_page' && fbHubNotice && (
                  <p className="rounded-lg border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-foreground" role="status" data-testid="connect-dialog-fb-hub-notice">
                    {fbHubNotice.message}
                  </p>
                )}
                {selected === 'facebook_page' && fbHubError ? <ErrorText>{errorMessage(fbHubError)}</ErrorText> : null}
                <label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground">
                  <Checkbox checked={inboxOptIn} onCheckedChange={(v) => setInboxOptIn(v === true)} />
                  <span>{t('connect.inboxOptIn')}</span>
                </label>
                <p className="text-xs text-subtle-foreground">{t('oauthHint')}</p>
                <Button
                  size="lg"
                  className="w-full max-md:min-h-11"
                  disabled={oauthPending || Boolean(fbHubPending)}
                  onClick={() => onStartOAuth(selected as OAuthProvider, inboxOptIn)}
                >
                  {t('connect.continueWith', { provider: providerName(selected) })}
                </Button>
                {oauthError ? <ErrorText>{errorMessage(oauthError)}</ErrorText> : null}
              </div>
            )}

            {selected === 'whatsapp' && (
              <form
                className="space-y-3"
                data-testid="whatsapp-connect"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (wa.accessToken.trim() && wa.phoneNumberId.trim() && wa.wabaId.trim()) connectWhatsApp.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="wa-token">{t('whatsappAccessToken')}</Label>
                  <Input id="wa-token" type="password" autoComplete="new-password" value={wa.accessToken} placeholder="EAAG..." onChange={(e) => setWa({ ...wa, accessToken: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="wa-phone">{t('whatsappPhoneNumberId')}</Label>
                  <Input id="wa-phone" autoComplete="off" inputMode="numeric" value={wa.phoneNumberId} onChange={(e) => setWa({ ...wa, phoneNumberId: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="wa-waba">{t('whatsappWabaId')}</Label>
                  <Input id="wa-waba" autoComplete="off" inputMode="numeric" value={wa.wabaId} onChange={(e) => setWa({ ...wa, wabaId: e.target.value })} />
                </div>
                <p className="text-xs text-subtle-foreground">{t('whatsappHint')}</p>
                <p className="text-xs text-warning" data-testid="whatsapp-billing">
                  {t('whatsappBilling')}
                </p>
                <Button type="submit" size="lg" className="w-full max-md:min-h-11" disabled={!wa.accessToken.trim() || !wa.phoneNumberId.trim() || !wa.wabaId.trim() || connectWhatsApp.isPending}>
                  {t('connectWith', { provider: providerName('whatsapp') })}
                </Button>
                {connectWhatsApp.error && <ErrorText>{errorMessage(connectWhatsApp.error)}</ErrorText>}
              </form>
            )}

            {selected === 'telegram' && (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (tg.botToken.trim() && tg.channel.trim()) connectTelegram.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="tg-token">{t('telegramBotToken')}</Label>
                  <Input id="tg-token" type="password" autoComplete="new-password" value={tg.botToken} placeholder="123456789:AA..." onChange={(e) => setTg({ ...tg, botToken: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tg-channel">{t('telegramChannel')}</Label>
                  <Input id="tg-channel" autoComplete="off" value={tg.channel} placeholder="@tenkenh" onChange={(e) => setTg({ ...tg, channel: e.target.value })} />
                </div>
                <p className="text-xs text-subtle-foreground">{t('telegramHint')}</p>
                <Button type="submit" size="lg" className="w-full max-md:min-h-11" disabled={!tg.botToken.trim() || !tg.channel.trim() || connectTelegram.isPending}>
                  {t('connectWith', { provider: providerName('telegram') })}
                </Button>
                {connectTelegram.error && <ErrorText>{errorMessage(connectTelegram.error)}</ErrorText>}
              </form>
            )}

            {selected === 'bluesky' && (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (bsky.handle.trim() && bsky.appPassword.trim()) connectBluesky.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="bsky-handle">{t('blueskyHandle')}</Label>
                  <Input id="bsky-handle" value={bsky.handle} autoComplete="off" placeholder="ten.bsky.social" onChange={(e) => setBsky({ ...bsky, handle: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="bsky-password">{t('blueskyAppPassword')}</Label>
                  <Input id="bsky-password" type="password" autoComplete="new-password" value={bsky.appPassword} placeholder="xxxx-xxxx-xxxx-xxxx" onChange={(e) => setBsky({ ...bsky, appPassword: e.target.value })} />
                </div>
                <p className="text-xs text-subtle-foreground">{t('blueskyHint')}</p>
                <Button type="submit" size="lg" className="w-full max-md:min-h-11" disabled={!bsky.handle.trim() || !bsky.appPassword.trim() || connectBluesky.isPending}>
                  {t('connectWith', { provider: providerName('bluesky') })}
                </Button>
                {connectBluesky.error && <ErrorText>{errorMessage(connectBluesky.error)}</ErrorText>}
              </form>
            )}

            {selected === 'mastodon' && (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (mdn.instance.trim() && mdn.accessToken.trim()) connectMastodon.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="mdn-instance">{t('mastodonInstance')}</Label>
                  <Input id="mdn-instance" autoComplete="off" value={mdn.instance} placeholder="mastodon.social" onChange={(e) => setMdn({ ...mdn, instance: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="mdn-token">{t('mastodonToken')}</Label>
                  <Input id="mdn-token" type="password" autoComplete="new-password" value={mdn.accessToken} onChange={(e) => setMdn({ ...mdn, accessToken: e.target.value })} />
                </div>
                <p className="text-xs text-subtle-foreground">{t('mastodonHint')}</p>
                <Button type="submit" size="lg" className="w-full max-md:min-h-11" disabled={!mdn.instance.trim() || !mdn.accessToken.trim() || connectMastodon.isPending}>
                  {t('connectWith', { provider: providerName('mastodon') })}
                </Button>
                {connectMastodon.error && <ErrorText>{errorMessage(connectMastodon.error)}</ErrorText>}
              </form>
            )}

            {selected === 'wordpress' && (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (wp.site.trim() && wp.username.trim() && wp.appPassword.trim()) connectWordPress.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="wp-site">{t('wordpressSite')}</Label>
                  <Input id="wp-site" autoComplete="off" value={wp.site} placeholder="https://tiemcuaban.vn" onChange={(e) => setWp({ ...wp, site: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="wp-username">{t('wordpressUsername')}</Label>
                  <Input id="wp-username" autoComplete="off" value={wp.username} onChange={(e) => setWp({ ...wp, username: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="wp-password">{t('wordpressAppPassword')}</Label>
                  <Input id="wp-password" type="password" autoComplete="new-password" value={wp.appPassword} placeholder="xxxx xxxx xxxx xxxx xxxx xxxx" onChange={(e) => setWp({ ...wp, appPassword: e.target.value })} />
                </div>
                <p className="text-xs text-subtle-foreground">{t('wordpressHint')}</p>
                <Button type="submit" size="lg" className="w-full max-md:min-h-11" disabled={!wp.site.trim() || !wp.username.trim() || !wp.appPassword.trim() || connectWordPress.isPending}>
                  {t('connectWith', { provider: providerName('wordpress') })}
                </Button>
                {connectWordPress.error && <ErrorText>{errorMessage(connectWordPress.error)}</ErrorText>}
              </form>
            )}

            {selected === 'discord' && (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (webhookUrl.trim()) connectDiscord.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="dc-webhook">{t('discordWebhook')}</Label>
                  <Input id="dc-webhook" type="password" autoComplete="new-password" value={webhookUrl} placeholder="https://discord.com/api/webhooks/..." onChange={(e) => setWebhookUrl(e.target.value)} />
                </div>
                <p className="text-xs text-subtle-foreground">{t('discordHint')}</p>
                <Button type="submit" size="lg" className="w-full max-md:min-h-11" disabled={!webhookUrl.trim() || connectDiscord.isPending}>
                  {t('connectWith', { provider: providerName('discord') })}
                </Button>
                {connectDiscord.error && <ErrorText>{errorMessage(connectDiscord.error)}</ErrorText>}
              </form>
            )}

            {selected === 'sandbox' && (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (sandboxName.trim()) connectSandbox.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="sandbox-name">{t('sandboxName')}</Label>
                  <Input id="sandbox-name" value={sandboxName} placeholder={t('sandboxPlaceholder')} onChange={(e) => setSandboxName(e.target.value)} />
                </div>
                <p className="text-xs text-subtle-foreground">{t('sandboxHint')}</p>
                <Button type="submit" size="lg" className="w-full max-md:min-h-11" disabled={!sandboxName.trim() || connectSandbox.isPending}>
                  {t('connectSandbox')}
                </Button>
                {connectSandbox.error && <ErrorText>{errorMessage(connectSandbox.error)}</ErrorText>}
              </form>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
