// SPDX-License-Identifier: AGPL-3.0-only
// Browser push on this device (#1238, the kernel's since #3736): hidden when the deployment has no VAPID keys. Turning it on asks the browser for permission, subscribes it and saves the subscription as the
// viewer's; off removes both. The viewer's other devices are listed with a way to remove each. One subscription serves every app's notices, so this sits in Settings (Thông báo của tôi) and on Social's
// notification settings alike.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  activateBrowserNotifications,
  isBrowserNotificationsEnabled,
  isLocalBrowserNotificationsSupported,
  setBrowserNotificationsEnabled,
  subscribeBrowserNotificationsEnabled,
} from '../lib/browser-notifications.ts';
import { isLudyDesktop } from '../lib/desktop-bridge.ts';
import { PushDenied, currentEndpoint, deviceOf, disablePush, enablePush, pushPermission, pushSupported } from '../lib/push.ts';
import { ErrorText } from './ui.tsx';

function BrowserNotificationsToggle({ denied, onDenied }: { denied: boolean; onDenied: () => void }) {
  const locale = useLocale();
  const isEn = locale === 'en';
  const hintId = useId();
  const enabled = useSyncExternalStore(
    subscribeBrowserNotificationsEnabled,
    () => isBrowserNotificationsEnabled(),
    () => false,
  );
  const [busy, setBusy] = useState(false);
  const [swError, setSwError] = useState(false);
  const unsupported = !isLocalBrowserNotificationsSupported();
  const mountedRef = useRef(true);
  const attemptSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (unsupported && enabled) {
      setBrowserNotificationsEnabled(false);
    }
  }, [unsupported, enabled]);

  const handleCheckedChange = (checked: boolean | 'indeterminate') => {
    const next = checked === true;
    if (!next) {
      attemptSeqRef.current += 1;
      setSwError(false);
      setBrowserNotificationsEnabled(false);
      return;
    }
    if (typeof Notification === 'undefined') return;
    if (unsupported) {
      attemptSeqRef.current += 1;
      setBrowserNotificationsEnabled(false);
      return;
    }
    const attemptSeq = ++attemptSeqRef.current;
    // Do not cancel on unmount so closing the notification popover mid-prompt/activation still persists opt-in.
    const isCurrentAttempt = () => attemptSeq === attemptSeqRef.current;
    if (Notification.permission === 'granted') {
      setBusy(true);
      setSwError(false);
      void activateBrowserNotifications({ shouldEnable: isCurrentAttempt })
        .then((result) => {
          if (mountedRef.current && isCurrentAttempt() && result === 'sw_failed') setSwError(true);
        })
        .finally(() => {
          if (mountedRef.current) setBusy(false);
        });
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
    setSwError(false);
    void request
      .then(async (permission) => {
        if (!isCurrentAttempt()) return;
        if (permission === 'granted') {
          const result = await activateBrowserNotifications({ shouldEnable: isCurrentAttempt });
          if (mountedRef.current && isCurrentAttempt() && result === 'sw_failed') setSwError(true);
        } else {
          if (permission === 'denied' && mountedRef.current) onDenied();
          setBrowserNotificationsEnabled(false);
        }
      })
      .catch(() => {
        if (isCurrentAttempt()) setBrowserNotificationsEnabled(false);
      })
      .finally(() => {
        if (mountedRef.current) setBusy(false);
      });
  };

  const showUnsupportedHint = unsupported;
  const showDeniedHint = !showUnsupportedHint && denied && !enabled;
  const showSwErrorHint = !showUnsupportedHint && !showDeniedHint && swError && !enabled;
  const hasHint = showUnsupportedHint || showDeniedHint || showSwErrorHint;

  return (
    <div className="space-y-1 border-t pt-3" data-testid="browser-notifications-setting">
      <label className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground sm:min-h-0">
        <Checkbox
          checked={enabled && !denied && !unsupported}
          disabled={busy || unsupported || (denied && !enabled)}
          aria-describedby={hasHint ? hintId : undefined}
          onCheckedChange={handleCheckedChange}
        />
        <span className="text-foreground">
          {isEn ? 'Browser notifications' : 'Thông báo trên trình duyệt'}
        </span>
      </label>
      {showUnsupportedHint ? (
        <p id={hintId} className="pl-6 text-xs text-subtle-foreground">
          {isEn ? 'Browser notifications are not supported on this device.' : 'Thiết bị này không hỗ trợ thông báo trên trình duyệt.'}
        </p>
      ) : showDeniedHint ? (
        <p id={hintId} className="pl-6 text-xs text-subtle-foreground">
          {isEn ? 'Blocked in browser settings.' : 'Đang bị chặn trong cài đặt trình duyệt.'}
        </p>
      ) : showSwErrorHint ? (
        <p id={hintId} role="alert" className="pl-6 text-xs text-destructive">
          {isEn ? 'Could not activate browser notifications. Please try again.' : 'Không thể bật thông báo trên trình duyệt. Vui lòng thử lại.'}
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
