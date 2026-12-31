// The service worker of browser push (#1238). It shows a push and opens its link, nothing else: no fetch handler (it
// caches and proxies nothing), no importScripts, no other script. Its scope is /assets/, so it controls no page.
// A push carries the product name, a short line naming the kind of notice and an app path; never the text of what it is about.
// The path is opened only when it is one of the app's notification paths, on this origin.
'use strict';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// Social: a post, the channels page, a new post for a channel, or the posts assigned to the reader (#1359).
const SOCIAL = new RegExp(`^(?:/o)?/[a-z0-9][a-z0-9-]{0,62}/social(/(channels|${UUID}|new\\?channel=${UUID})|\\?assignee=me)$`);
// Meetings (#3736): a meeting, or the list.
const MEETINGS = new RegExp(`^(?:/o)?/[a-z0-9][a-z0-9-]{0,62}/meetings(/${UUID})?$`);
// Notifications (#14114, #14120): the work or Social notifications screen.
const NOTIFICATIONS = new RegExp('^(?:/o)?/[a-z0-9][a-z0-9-]{0,62}/(?:social/)?notifications$');
const PATH = { test: (value) => SOCIAL.test(value) || MEETINGS.test(value) || NOTIFICATIONS.test(value) };
const text = (value, max) => (typeof value === 'string' ? value.replace(/\p{Cc}+/gu, ' ').trim().slice(0, max) : '');
const safePath = (value) => (typeof value === 'string' && PATH.test(value) ? value : null);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = text(data.title, 60) || 'Ludy';
  const path = safePath(data.url);
  event.waitUntil(
    self.registration.showNotification(title, {
      body: text(data.body, 120),
      tag: text(data.tag, 120) || undefined,
      icon: '/assets/icon-192.png',
      data: { path },
    }),
  );
});

const SW_CAPABILITY_PING = 'ludy-sw-capabilities';
const SW_CAPABILITY_VERSION = 2;
const SW_NOTIFICATION_PING = 'ludy-notification-ping';
const SW_NOTIFICATION_CLICK = 'ludy-notification-click';
const NON_ORG_TOP_PATH = /^\/(?:login|signup|reset-password|forgot-password|verify-email|onboarding|mfa|clients|oauth|kiosk|api|assets|-)(?:\/|$)/;
const ORG_PREFIX_RE = /^(?:\/o)?\/([a-z0-9][a-z0-9-]{0,62})(?:\/|$)/;
const SW_CLICK_ACK_TIMEOUT_MS = 250;

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object' || data.type !== SW_CAPABILITY_PING) return;
  const port = event.ports && event.ports[0];
  if (!port || typeof port.postMessage !== 'function') return;
  port.postMessage({ version: SW_CAPABILITY_VERSION, notifications: true });
});

const clientOrgSlug = (clientUrl) => {
  try {
    const parsed = new URL(clientUrl);
    if (parsed.origin !== self.location.origin || NON_ORG_TOP_PATH.test(parsed.pathname)) return null;
    const match = ORG_PREFIX_RE.exec(parsed.pathname);
    return match ? match[1] : null;
  } catch {
    return null;
  }
};

const pickAcknowledgingClient = (candidates, targetOrg, path) =>
  new Promise((resolve) => {
    if (candidates.length === 0) {
      resolve(null);
      return;
    }
    let done = false;
    let remainingSameOrg = candidates.filter((entry) => entry.org === targetOrg).length;
    let remainingTotal = candidates.length;
    let fallbackClient = null;
    const openPorts = [];

    const finish = (chosen) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const port of openPorts) {
        try {
          port.close();
        } catch {
          // Ignore port close errors.
        }
      }
      resolve(chosen);
    };

    const timer = setTimeout(() => finish(fallbackClient), SW_CLICK_ACK_TIMEOUT_MS);

    for (const entry of candidates) {
      const isSameOrg = entry.org === targetOrg;
      let settled = false;
      const settle = (acked) => {
        if (settled || done) return;
        settled = true;
        remainingTotal -= 1;
        if (isSameOrg) remainingSameOrg -= 1;
        if (acked) {
          if (isSameOrg) {
            finish(entry.client);
            return;
          }
          fallbackClient ??= entry.client;
        }
        if (remainingTotal === 0 || (remainingSameOrg === 0 && fallbackClient !== null)) {
          finish(fallbackClient);
        }
      };

      const channel = new self.MessageChannel();
      openPorts.push(channel.port1);
      channel.port1.onmessage = () => settle(true);
      try {
        entry.client.postMessage({ type: SW_NOTIFICATION_PING, path }, [channel.port2]);
      } catch {
        settle(false);
      }
    }
  });

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = safePath(event.notification.data && event.notification.data.path);
  if (!path) return;
  const url = new URL(path, self.location.origin);
  if (url.origin !== self.location.origin) return;
  const targetOrg = clientOrgSlug(url.href);
  event.waitUntil(
    (async () => {
      if (
        typeof self.clients.matchAll === 'function' &&
        typeof self.MessageChannel === 'function' &&
        typeof setTimeout === 'function'
      ) {
        try {
          const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          const candidates = clients
            .map((client) => ({ client, org: client && typeof client.url === 'string' ? clientOrgSlug(client.url) : null }))
            .filter((entry) => entry.org !== null && typeof entry.client.focus === 'function' && typeof entry.client.postMessage === 'function');
          const chosen = await pickAcknowledgingClient(candidates, targetOrg, path);
          if (chosen) {
            chosen.postMessage({ type: SW_NOTIFICATION_CLICK, path });
            try {
              await chosen.focus();
            } catch {
              // Navigation was already dispatched to the acknowledged client.
            }
            return;
          }
        } catch {
          // Fall back to opening a new window if focusing an existing client fails.
        }
      }
      await self.clients.openWindow(url.href);
    })(),
  );
});
