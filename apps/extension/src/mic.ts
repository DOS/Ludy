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
  focus?: () => void;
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

export function createChromeTabClosers(
  chromeApi: ChromeTabsApi | undefined,
): Pick<MicPageDeps, 'currentTabId' | 'removeTab'> {
  return {
    currentTabId: async () => {
      const tabs = chromeApi?.tabs;
      if (typeof tabs?.getCurrent !== 'function') return undefined;
      return (await tabs.getCurrent())?.id;
    },
    removeTab: async (id) => {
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
  const root = doc.getElementById('root');
  doc.title = T.micTitle;

  let inFlight = false;
  let requestSeq = 0;
  let disposed = false;
  let closing = false;
  let closeTimer: unknown = null;
  let closeTimerSeq = 0;
  let closeButton: MicElement | null = null;

  function clearCloseTimer(): void {
    closeTimerSeq += 1;
    if (closeTimer === null) return;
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
    if (closeButton) closeButton.disabled = true;
    clearCloseTimer();
    let closed = false;
    try {
      try {
        const id = await deps.currentTabId();
        if (disposed) return;
        if (id !== undefined) {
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
        if (closeButton) closeButton.disabled = false;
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
    if (!root) return;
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
    if (!deps.getUserMedia) {
      renderCard('unavailable');
      return;
    }
    inFlight = true;
    const seq = ++requestSeq;
    renderCard('waiting');
    let pending: Promise<MicStream>;
    try {
      pending = deps.getUserMedia();
    } catch (err) {
      inFlight = false;
      renderCard(classifyMediaError(err));
      return;
    }
    pending.then(
      (stream) => {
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
        closeTimer = deps.setTimeout(() => {
          if (timerSeq !== closeTimerSeq) return;
          closeTimer = null;
          void closeThisTab();
        }, CLOSE_DELAY_MS);
      },
      (err) => {
        if (seq !== requestSeq) return;
        inFlight = false;
        if (disposed || closing) return;
        renderCard(classifyMediaError(err));
      },
    );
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
  win.addEventListener('pagehide', dispose);
  win.addEventListener('beforeunload', dispose);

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
