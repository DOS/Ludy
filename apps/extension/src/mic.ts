// SPDX-License-Identifier: AGPL-3.0-only
// An offscreen document cannot show the browser's microphone prompt, so the member answers it once on this page, opened
// by the member's own click when they turn meeting capture on (#7919). It records nothing: the stream is stopped at once,
// and the tab closes automatically after permission is granted so focus returns to the meeting tab.
// Its words come from strings.ts, like the popup's (English for an English browser, Vietnamese otherwise).
// Hardened (#10042): no crash without mediaDevices, Retry and Close on a denial, serialized requests that never leak a
// track, a close that falls back to window.close(), and timers cleared when the page goes away.
import { T } from './strings.ts';

type MicViewState = 'waiting' | 'granted' | 'denied' | 'unavailable';

interface MicTrack {
  stop: () => void;
}
interface MicStream {
  getTracks: () => MicTrack[];
}
interface MicElement {
  className: string;
  id: string;
  textContent: string | null;
  type?: string;
  src?: string;
  alt?: string;
  width?: number;
  height?: number;
  disabled?: boolean;
  hidden?: boolean;
  focus?: () => void;
  remove?: () => void;
  addEventListener: (type: string, listener: () => void) => void;
  setAttribute: (name: string, value: string) => void;
  append: (...items: MicElement[]) => void;
}
export interface MicPageDeps {
  document: {
    title: string;
    getElementById: (id: string) => { replaceChildren: (...items: MicElement[]) => void } | null;
    createElement: (tag: string) => MicElement;
  };
  window: {
    top: unknown;
    close: () => void;
    addEventListener: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  getUserMedia: (() => Promise<MicStream>) | null;
  currentTabId: () => Promise<number | undefined>;
  removeTab: (id: number) => Promise<void>;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface MicPage {
  request: () => void;
  dispose: () => void;
}

export interface ChromeTabsApi {
  tabs?:
    | {
        getCurrent?: (() => Promise<{ id?: number | undefined } | undefined>) | undefined;
        remove?: ((id: number) => Promise<void>) | undefined;
      }
    | undefined;
}

function isValidTabId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

export function createChromeTabClosers(
  chromeApi: ChromeTabsApi | undefined,
): Pick<MicPageDeps, 'currentTabId' | 'removeTab'> {
  return {
    currentTabId: async () => {
      const tabs = chromeApi?.tabs;
      if (typeof tabs?.getCurrent !== 'function') return undefined;
      const id = (await tabs.getCurrent())?.id;
      return isValidTabId(id) ? id : undefined;
    },
    removeTab: async (id) => {
      if (!isValidTabId(id)) {
        throw new Error('Invalid Chrome tab id');
      }
      const tabs = chromeApi?.tabs;
      if (typeof tabs?.remove !== 'function') {
        throw new Error('chrome.tabs.remove unavailable');
      }
      await tabs.remove(id);
    },
  };
}

const CLOSE_DELAY_MS = 1600;

function classifyMediaError(err: unknown): 'denied' | 'unavailable' {
  try {
    const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined;
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'unavailable';
  } catch {
    // Fall back to 'denied' if reading error metadata throws.
  }
  return 'denied';
}

function stopStreamTracks(stream: MicStream): void {
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Keep stopping remaining tracks if one track.stop() throws.
      }
    }
  } catch {
    // Ignore getTracks() or iteration errors so cleanup never traps inFlight.
  }
}

export function bootMicPage(deps: MicPageDeps): MicPage | null {
  const { document: doc, window: win } = deps;
  // Framed by another page (or cross-origin access denied): render nothing and never request media devices.
  let isTopWindow = false;
  try {
    isTopWindow = win.top === win;
  } catch {
    return null;
  }
  if (!isTopWindow) return null;
  let foundRoot: ReturnType<MicPageDeps['document']['getElementById']> = null;
  try {
    foundRoot = doc.getElementById('root');
  } catch {
    foundRoot = null;
  }
  if (!foundRoot) {
    return {
      request: () => undefined,
      dispose: () => undefined,
    };
  }
  const root = foundRoot;
  doc.title = T.micTitle;

  let inFlight = false;
  let requestSeq = 0;
  let disposed = false;
  let closing = false;
  let closeTimer: unknown = null;
  let closeTimerSeq = 0;
  let closeButton: MicElement | null = null;
  let countdownEl: MicElement | null = null;

  function clearCountdown(): void {
    const el = countdownEl;
    countdownEl = null;
    if (!el) return;
    try {
      el.textContent = '';
    } catch {
      // Ignore DOM teardown errors on minimal or detached elements.
    }
    try {
      el.hidden = true;
    } catch {
      // Ignore DOM teardown errors on minimal or detached elements.
    }
    try {
      el.setAttribute('aria-hidden', 'true');
    } catch {
      // Ignore DOM teardown errors on minimal or detached elements.
    }
    try {
      el.remove?.();
    } catch {
      // Ignore DOM teardown errors on minimal or detached elements.
    }
  }

  function clearCloseTimer(): void {
    closeTimerSeq += 1;
    if (closeTimer === null || closeTimer === undefined) return;
    const handle = closeTimer;
    closeTimer = null;
    try {
      deps.clearTimeout(handle);
    } catch {
      // Ignore timer teardown failures so disposal and close paths still complete.
    }
  }

  async function closeThisTab(): Promise<void> {
    if (disposed || closing) return;
    closing = true;
    if (closeButton) {
      try {
        closeButton.disabled = true;
      } catch {
        // Ignore button state errors so close attempt still runs.
      }
    }
    clearCloseTimer();
    clearCountdown();
    let closed = false;
    try {
      try {
        const id = await deps.currentTabId();
        if (disposed) return;
        if (isValidTabId(id)) {
          await deps.removeTab(id);
          closed = true;
          return;
        }
      } catch {
        // fall through to window.close()
      }
      if (disposed) return;
      try {
        win.close();
        closed = true;
      } catch {
        // nothing more to do
      }
    } finally {
      if (!closed && !disposed) {
        closing = false;
        clearCountdown();
        if (closeButton) {
          try {
            closeButton.disabled = false;
          } catch {
            // Ignore button re-enable errors on detached elements.
          }
        }
      }
    }
  }

  function button(label: string, onClick: () => void, id: string): MicElement {
    const b = doc.createElement('button');
    b.type = 'button';
    b.id = id;
    b.className = 'btn btn-secondary';
    b.textContent = label;
    b.setAttribute('aria-label', label);
    b.addEventListener('click', onClick);
    return b;
  }

  function renderCard(state: MicViewState): void {
    closeButton = null;
    countdownEl = null;
    const card = doc.createElement('div');
    card.className = 'connected-card';

    const logo = doc.createElement('img');
    logo.className = 'connected-logo';
    logo.src = 'icons/icon-48.png';
    logo.alt = '';
    logo.width = 48;
    logo.height = 48;

    const failed = state === 'denied' || state === 'unavailable';
    const badge = doc.createElement('span');
    badge.className = `status-badge ${state === 'granted' ? 'badge-success' : failed ? 'badge-danger' : 'badge-warn'}`;
    badge.textContent = state === 'granted' ? T.micStatusOk : failed ? T.micStatusDenied : T.micStatusWaiting;

    const heading = doc.createElement('h1');
    heading.id = 'heading';
    heading.textContent = T.micHeading;

    const status = doc.createElement('p');
    status.id = 'status';
    status.className = failed ? 'connected-body error' : 'connected-body';
    status.setAttribute('role', failed ? 'alert' : 'status');
    status.setAttribute('aria-live', failed ? 'assertive' : 'polite');
    status.textContent =
      state === 'granted'
        ? T.micDone
        : state === 'denied'
          ? T.micDenied
          : state === 'unavailable'
            ? T.micUnavailable
            : T.micPrompt;

    card.append(logo, badge, heading, status);
    let primaryButton: MicElement | null = null;
    if (state === 'granted') {
      const countdown = doc.createElement('p');
      countdown.id = 'close-countdown';
      countdown.className = 'countdown';
      countdown.setAttribute('role', 'status');
      countdown.textContent = T.connectedCountdown.replace('{seconds}', '1');
      countdownEl = countdown;
      closeButton = button(T.micClose, () => void closeThisTab(), 'mic-close');
      if (closing) closeButton.disabled = true;
      primaryButton = closeButton;
      card.append(countdown, closeButton);
    } else if (failed) {
      const actions = doc.createElement('div');
      actions.className = 'actions';
      if (state === 'denied') {
        const retryButton = button(T.micRetry, request, 'mic-retry');
        primaryButton = retryButton;
        actions.append(retryButton);
      }
      closeButton = button(T.micClose, () => void closeThisTab(), 'mic-close');
      if (closing) closeButton.disabled = true;
      if (!primaryButton) primaryButton = closeButton;
      actions.append(closeButton);
      card.append(actions);
    }
    root.replaceChildren(card);
    try {
      primaryButton?.focus?.();
    } catch {
      // Ignore focus errors in non-interactive or detached environments.
    }
  }

  function request(): void {
    if (disposed || inFlight || closing) return;
    clearCloseTimer();
    if (typeof deps.getUserMedia !== 'function') {
      renderCard('unavailable');
      return;
    }
    inFlight = true;
    const seq = ++requestSeq;
    renderCard('waiting');
    let pending: unknown;
    try {
      pending = deps.getUserMedia();
    } catch (err) {
      if (seq === requestSeq) inFlight = false;
      if (!disposed && !closing) renderCard(classifyMediaError(err));
      return;
    }
    let thenFn: unknown;
    try {
      thenFn =
        (typeof pending === 'object' || typeof pending === 'function') && pending !== null
          ? (pending as { then?: unknown }).then
          : undefined;
    } catch (err) {
      if (seq === requestSeq) inFlight = false;
      if (!disposed && !closing) renderCard(classifyMediaError(err));
      return;
    }
    if (typeof thenFn !== 'function') {
      if (seq === requestSeq) inFlight = false;
      if (!disposed && !closing) renderCard('denied');
      return;
    }

    let settled = false;
    const onFulfilled = (stream: MicStream): void => {
      if (settled) {
        stopStreamTracks(stream);
        return;
      }
      settled = true;
      // Always release the microphone, even for a stale or disposed request.
      try {
        stopStreamTracks(stream);
      } finally {
        if (seq === requestSeq) inFlight = false;
      }
      if (seq !== requestSeq || disposed || closing) return;
      renderCard('granted');
      clearCloseTimer();
      const timerSeq = closeTimerSeq;
      try {
        const handle = deps.setTimeout(() => {
          if (timerSeq !== closeTimerSeq) return;
          closeTimer = null;
          void closeThisTab();
        }, CLOSE_DELAY_MS);
        if (timerSeq === closeTimerSeq && !disposed && !closing) {
          closeTimer = handle;
        } else {
          try {
            deps.clearTimeout(handle);
          } catch {
            // Ignore timer teardown failures.
          }
        }
      } catch {
        closeTimer = null;
        clearCountdown();
      }
    };

    const onRejected = (err: unknown): void => {
      if (settled) return;
      settled = true;
      if (seq !== requestSeq) return;
      inFlight = false;
      if (disposed || closing) return;
      renderCard(classifyMediaError(err));
    };

    try {
      const chained = (thenFn as Promise<MicStream>['then']).call(pending, onFulfilled, onRejected);
      try {
        if (
          (typeof chained === 'object' || typeof chained === 'function') &&
          chained !== null &&
          typeof (chained as { then?: unknown }).then === 'function'
        ) {
          (chained as Promise<unknown>).then(undefined, () => undefined);
        }
      } catch {
        // Ignore chained thenable errors once handlers are attached.
      }
    } catch (err) {
      if (seq === requestSeq) inFlight = false;
      if (!settled && !disposed && !closing) {
        settled = true;
        renderCard(classifyMediaError(err));
      }
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    requestSeq += 1;
    inFlight = false;
    clearCloseTimer();
    try {
      win.removeEventListener?.('pagehide', dispose);
    } catch {
      // Ignore listener teardown failures during page unload.
    }
    try {
      win.removeEventListener?.('beforeunload', dispose);
    } catch {
      // Ignore listener teardown failures during page unload.
    }
  }
  try {
    win.addEventListener('pagehide', dispose);
  } catch {
    // Ignore listener setup failures in restricted environments.
  }
  try {
    win.addEventListener('beforeunload', dispose);
  } catch {
    // Ignore listener setup failures in restricted environments.
  }

  request();
  return { request, dispose };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' && typeof chrome !== 'undefined') {
  const tabClosers = createChromeTabClosers(chrome);
  bootMicPage({
    document: document as unknown as MicPageDeps['document'],
    window: window as unknown as MicPageDeps['window'],
    getUserMedia: navigator.mediaDevices?.getUserMedia
      ? () => navigator.mediaDevices.getUserMedia({ audio: true })
      : null,
    currentTabId: tabClosers.currentTabId,
    removeTab: tabClosers.removeTab,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  });
}
