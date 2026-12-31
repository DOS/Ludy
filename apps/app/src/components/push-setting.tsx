// SPDX-License-Identifier: AGPL-3.0-only
// Browser push on this device (#1238, the kernel's since #3736): hidden when the deployment has no VAPID keys. Turning it on asks the browser for permission, subscribes it and saves the subscription as the
// viewer's; off removes both. The viewer's other devices are listed with a way to remove each. One subscription serves every app's notices, so this sits in Settings (Thông báo của tôi) and on Social's
// notification settings alike.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  isBrowserNotificationsEnabled,
  setBrowserNotificationsEnabled,
  subscribeBrowserNotificationsEnabled,
} from '../lib/browser-notifications.ts';
import { isLudyDesktop } from '../lib/desktop-bridge.ts';
import { PushDenied, currentEndpoint, deviceOf, disablePush, enablePush, pushPermission, pushSupported } from '../lib/push.ts';
import { ErrorText } from './ui.tsx';

function BrowserNotificationsToggle({ denied, onDenied }: { denied: boolean; onDenied: () => void }) {
  const locale = useLocale();
  const isEn = locale === 'en';
  const enabled = useSyncExternalStore(
    subscribeBrowserNotificationsEnabled,
    () => isBrowserNotificationsEnabled(),
    () => false,
  );
  const [busy, setBusy] = useState(false);

  const handleCheckedChange = (checked: boolean | 'indeterminate') => {
    const next = checked === true;
    if (!next) {
      setBrowserNotificationsEnabled(false);
      return;
    }
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'granted') {
      setBrowserNotificationsEnabled(true);
      return;
    }
    if (Notification.permission === 'denied') {
      onDenied();
      setBrowserNotificationsEnabled(false);
      return;
    }
    // Call synchronously inside the click handler so Safari keeps user activation, while guarding against sync throws.
    let request: Promise<NotificationPermission>;
    try {
      request = Promise.resolve(Notification.requestPermission());
    } catch {
      setBrowserNotificationsEnabled(false);
      return;
    }
    setBusy(true);
    void request
      .then((permission) => {
        if (permission === 'granted') {
          setBrowserNotificationsEnabled(true);
        } else {
          if (permission === 'denied') onDenied();
          setBrowserNotificationsEnabled(false);
        }
      })
      .catch(() => {
        setBrowserNotificationsEnabled(false);
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <div className="space-y-1 border-t pt-3" data-testid="browser-notifications-setting">
      <label className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground sm:min-h-0">
        <Checkbox
          checked={enabled && !denied}
          disabled={busy || (denied && !enabled)}
          onCheckedChange={handleCheckedChange}
        />
        <span className="text-foreground">
          {isEn ? 'Browser notifications' : 'Thông báo trên trình duyệt'}
        </span>
      </label>
      {denied && !enabled ? (
        <p className="pl-6 text-xs text-subtle-foreground">
          {isEn ? 'Blocked in browser settings.' : 'Đang bị chặn trong cài đặt trình duyệt.'}
        </p>
      ) : null}
    </div>
  );
}

export function PushSetting() {
  const t = useTranslations('notifications');
  const f = useFormat();
  const supported = pushSupported();
  const [mounted, setMounted] = useState(false);
  // undefined while the browser is asked for its subscription.
  const [endpoint, setEndpoint] = useState<string | null | undefined>(supported ? undefined : null);
  const [denied, setDenied] = useState(
    () => (typeof Notification !== 'undefined' && Notification.permission === 'denied') || pushPermission() === 'denied',
  );
  useEffect(() => {
    setMounted(true);
  }, []);
  useEffect(() => {
    if (!supported) return;
    let gone = false;
    currentEndpoint()
      .then((e) => !gone && setEndpoint(e))
      .catch(() => !gone && setEndpoint(null));
    return () => {
      gone = true;
    };
  }, [supported]);
  const status = useQuery({ ...orpc.notifications.push.status.queryOptions({ input: { endpoint: endpoint ?? null } }), enabled: endpoint !== undefined });
  const reload = () => void queryClient.invalidateQueries({ queryKey: orpc.notifications.push.status.key() });
  const toggle = useMutation({
    mutationFn: async (on: boolean) => {
      if (on) {
        const publicKey = status.data?.publicKey;
        if (!publicKey) return;
        const sub = await enablePush(publicKey);
        const device = deviceOf(navigator.userAgent);
        const label = device.browser && device.os ? t('pushDevice', { browser: device.browser, os: device.os }) : (device.browser ?? device.os ?? undefined);
        await client.notifications.push.subscribe({ ...sub, ...(label ? { label } : {}) });
        setBrowserNotificationsEnabled(false);
        setEndpoint(sub.endpoint);
      } else {
        if (endpoint) await client.notifications.push.unsubscribe({ endpoint });
        await disablePush();
        setBrowserNotificationsEnabled(false);
        setEndpoint(null);
      }
    },
    onError: (error) => {
      if (error instanceof PushDenied) setDenied(true);
    },
    onSettled: reload,
  });
  const remove = useMutation({ mutationFn: (id: string) => client.notifications.push.unsubscribe({ id }), onSettled: reload });
  const pushEnabled = Boolean(status.data?.enabled);
  const on = toggle.isPending && toggle.variables !== undefined ? toggle.variables : Boolean(status.data?.subscribed);
  const statusReady = status.data !== undefined || status.isError || !supported;
  const showBrowserToggle =
    mounted &&
    statusReady &&
    !isLudyDesktop() &&
    typeof Notification !== 'undefined' &&
    (!pushEnabled || !on);
  if (!pushEnabled && !showBrowserToggle) return null;
  const devices = status.data?.devices ?? [];
  return (
    <>
      {pushEnabled ? (
        <div className="space-y-2 border-t pt-3" data-testid="push-setting">
      <label className="flex items-start gap-2 text-sm text-muted-foreground">
        <Checkbox checked={supported && on} disabled={!supported || toggle.isPending || (denied && !on)} onCheckedChange={(checked) => toggle.mutate(checked === true)} />
        <span>
          <span className="block text-foreground">{t('push')}</span>
          <span className="block text-xs text-subtle-foreground">{!supported ? t('pushUnsupported') : denied && !on ? t('pushDenied') : t('pushHint')}</span>
        </span>
      </label>
      {devices.length > 0 && (
        <div className="space-y-1 pl-6">
          <p className="text-xs font-medium text-muted-foreground">{t('pushDevices')}</p>
          <ul className="space-y-1">
            {devices.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-2 text-xs text-subtle-foreground">
                <span className="min-w-0 truncate">
                  {d.label ?? t('pushUnknownDevice')}
                  {d.current ? ` (${t('pushThisDevice')})` : ''} · {t('pushSince', { date: f.date(d.createdAt) })}
                </span>
                {!d.current && (
                  <Button variant="ghost" size="sm" aria-label={`${t('pushRemove')}: ${d.label ?? t('pushUnknownDevice')}`} disabled={remove.isPending} onClick={() => remove.mutate(d.id)}>
                    {t('pushRemove')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
          {(toggle.error && !(toggle.error instanceof PushDenied)) || remove.error ? <ErrorText>{errorMessage(toggle.error ?? remove.error)}</ErrorText> : null}
        </div>
      ) : null}
      {showBrowserToggle ? <BrowserNotificationsToggle denied={denied} onDenied={() => setDenied(true)} /> : null}
    </>
  );
}
