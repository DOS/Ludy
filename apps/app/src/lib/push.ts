// Browser push on this device (#1238): the service worker, the browser's push subscription, and the one Trusted Types
// policy the SPA may create. The kernel's CSP enforces Trusted Types and names a single policy, ludy-sw, once
// (apps/kernel/src/http.ts); navigator.serviceWorker.register() is a script-URL sink, so the worker's URL goes through
// that policy, created only when a member turns push on. Its createScriptURL hands back the worker's fixed URL and
// throws for anything else; it has no createHTML or createScript, so every HTML and script sink still refuses strings.
//
// The worker lives under /assets (the only static path the kernel serves) with the scope /assets/: it controls no page
// and intercepts no request, which push does not need; it only shows a push and opens its link.

export const SW_URL = '/assets/sw.js';
export const SW_SCOPE = '/assets/';
export const SW_POLICY = 'ludy-sw';

// The policy's only rule: the service worker's own URL, exactly.
export function swScriptUrl(input: string): string {
  if (input !== SW_URL) throw new TypeError('ludy-sw only allows the service worker script');
  return input;
}

interface ScriptUrlPolicy {
  createScriptURL(input: string): unknown;
}
interface TrustedTypesFactory {
  createPolicy(name: string, rules: { createScriptURL: (input: string) => string }): ScriptUrlPolicy;
}

let policy: ScriptUrlPolicy | null = null;
// The worker's URL as register() takes it: through ludy-sw where the browser has Trusted Types, created on first use.
function workerUrl(): string {
  const tt = (globalThis as { trustedTypes?: TrustedTypesFactory }).trustedTypes;
  if (!tt) return SW_URL;
  policy ??= tt.createPolicy(SW_POLICY, { createScriptURL: swScriptUrl });
  // A TrustedScriptURL; register() accepts it where it accepts the string.
  return policy.createScriptURL(SW_URL) as string;
}

export function pushSupported(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

export function pushPermission(): NotificationPermission | null {
  return pushSupported() ? Notification.permission : null;
}

async function registration(): Promise<ServiceWorkerRegistration | undefined> {
  return navigator.serviceWorker.getRegistration(SW_SCOPE);
}

// The push service's endpoint of this browser's subscription, or null when it has none.
export async function currentEndpoint(): Promise<string | null> {
  if (!pushSupported()) return null;
  const sub = await (await registration())?.pushManager.getSubscription();
  return sub?.endpoint ?? null;
}

const SW_ACTIVATE_TIMEOUT_MS = 10_000;

interface PendingWorkerLike {
  readonly state?: string;
  addEventListener?: (type: 'statechange', listener: () => void) => void;
  removeEventListener?: (type: 'statechange', listener: () => void) => void;
}

function waitForWorkerActivation(worker: PendingWorkerLike): Promise<void> {
  if (worker.state === 'activated') return Promise.resolve();
  if (worker.state === 'redundant') return Promise.reject(new Error('service worker not installed'));
  const addListener = worker.addEventListener;
  if (typeof addListener !== 'function') return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      worker.removeEventListener?.('statechange', onStateChange);
    };
    const onStateChange = () => {
      if (settled) return;
      if (worker.state === 'activated') {
        settled = true;
        cleanup();
        resolve();
      } else if (worker.state === 'redundant') {
        settled = true;
        cleanup();
        reject(new Error('service worker not installed'));
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('service worker activation timed out'));
    }, SW_ACTIVATE_TIMEOUT_MS);
    addListener.call(worker, 'statechange', onStateChange);
  });
}

// A registration's worker once it is active: subscribe() and showNotification() need one, and
// navigator.serviceWorker.ready never settles for a worker whose scope holds no page.
function active(reg: ServiceWorkerRegistration): Promise<void> {
  const activeWorker = reg.active;
  const worker = activeWorker?.state === 'activating' ? activeWorker : (activeWorker ? null : (reg.installing ?? reg.waiting));
  return worker ? waitForWorkerActivation(worker) : Promise.resolve();
}

// Waits for a pending installing/waiting (or activating) worker even when an older worker is still
// active. Used after reg.update() when replacing an outdated worker on Android without making
// enablePush() fail on unrelated background updates.
export async function waitForServiceWorkerUpdate<
  T extends {
    readonly active?: unknown;
    readonly installing?: unknown;
    readonly waiting?: unknown;
  },
>(reg: T): Promise<T> {
  const activeWorker = reg.active as PendingWorkerLike | null | undefined;
  const pending =
    (reg.installing as PendingWorkerLike | null | undefined) ??
    (reg.waiting as PendingWorkerLike | null | undefined) ??
    (activeWorker?.state === 'activating' ? activeWorker : null);
  if (pending) await waitForWorkerActivation(pending);
  return reg;
}

export function notificationServiceWorkerSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof navigator.serviceWorker?.register === 'function'
  );
}

// Registers the notification service worker under /assets/ and waits until it is active.
// Shared by Web Push and local browser notifications so the single ludy-sw Trusted Types policy
// stays centralized in this module.
export async function ensureNotificationServiceWorker(): Promise<ServiceWorkerRegistration> {
  const reg = await navigator.serviceWorker.register(workerUrl(), { scope: SW_SCOPE });
  await active(reg);
  return reg;
}

export function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const b64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

const sameKey = (a: ArrayBuffer | null, b: Uint8Array) => a !== null && a.byteLength === b.length && new Uint8Array(a).every((v, i) => v === b[i]);

export class PushDenied extends Error {
  constructor() {
    super('notifications not allowed');
    this.name = 'PushDenied';
  }
}

// Asks for permission, registers the worker and subscribes with the deployment's key (again when the key changed).
export async function enablePush(publicKey: string): Promise<{ endpoint: string; p256dh: string; auth: string }> {
  if ((await Notification.requestPermission()) !== 'granted') throw new PushDenied();
  const reg = await ensureNotificationServiceWorker();
  const key = keyBytes(publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!json.endpoint || !p256dh || !auth) throw new Error('push subscription without keys');
  return { endpoint: json.endpoint, p256dh, auth };
}

// Ends this browser's subscription; the server row is removed by the caller.
export async function disablePush(): Promise<void> {
  const sub = await (await registration())?.pushManager.getSubscription();
  await sub?.unsubscribe();
}

// On sign-out (#1238): a shared browser must not carry one person's notices into the next person's session. Removes
// this device's row in the org of the page while the session still works (removeRow, best effort, within the time
// budget), then ends the browser's subscription, so the push service answers 410 for it and the worker deletes the
// rows of the other orgs at their next push. Never throws.
export async function forgetPushDevice(removeRow?: (endpoint: string) => Promise<unknown>, timeoutMs = 2000): Promise<void> {
  try {
    const endpoint = await currentEndpoint();
    if (!endpoint) return;
    if (removeRow) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const removed = removeRow(endpoint).catch(() => undefined);
      await Promise.race([removed, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
      clearTimeout(timer);
    }
    await disablePush();
  } catch {
    // Best effort: signing out goes on.
  }
}

// The browser and system a user agent names, for the device list ("Chrome", "Windows"); null when unknown.
export function deviceOf(userAgent: string): { browser: string | null; os: string | null } {
  const browser = /Edg\//.test(userAgent)
    ? 'Edge'
    : /OPR\//.test(userAgent)
      ? 'Opera'
      : /Firefox\//.test(userAgent)
        ? 'Firefox'
        : /(Chrome|CriOS)\//.test(userAgent)
          ? 'Chrome'
          : /Safari\//.test(userAgent)
            ? 'Safari'
            : null;
  const os = /Android/.test(userAgent)
    ? 'Android'
    : /iPhone|iPad|iPod/.test(userAgent)
      ? 'iOS'
      : /Windows/.test(userAgent)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(userAgent)
          ? 'macOS'
          : /CrOS/.test(userAgent)
            ? 'ChromeOS'
            : /Linux/.test(userAgent)
              ? 'Linux'
              : null;
  return { browser, os };
}
