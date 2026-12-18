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

const CLOSE_DELAY_MS = 1600;

export function bootMicPage(deps: MicPageDeps): MicPage | null {
  const { document: doc, window: win } = deps;
  // Framed by another page: render nothing and never request media devices.
  if (win.top !== win) return null;
  const root = doc.getElementById('root');
  doc.title = T.micTitle;

  let inFlight = false;
  let requestSeq = 0;
  let disposed = false;
  let closeTimer: unknown = null;

  async function closeThisTab(): Promise<void> {
    if (closeTimer !== null) deps.clearTimeout(closeTimer);
    closeTimer = null;
    try {
      const id = await deps.currentTabId();
      if (id !== undefined) {
        await deps.removeTab(id);
        return;
      }
    } catch {
      // fall through to window.close()
    }
    try {
      win.close();
    } catch {
      // nothing more to do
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
    if (state === 'granted') {
      const countdown = doc.createElement('p');
      countdown.id = 'close-countdown';
      countdown.className = 'countdown';
      countdown.setAttribute('role', 'status');
      countdown.textContent = T.connectedCountdown.replace('{seconds}', '1');
      card.append(countdown, button(T.micClose, () => void closeThisTab(), 'mic-close'));
    } else if (failed) {
      const actions = doc.createElement('div');
      actions.className = 'actions';
      if (state === 'denied') actions.append(button(T.micRetry, request, 'mic-retry'));
      actions.append(button(T.micClose, () => void closeThisTab(), 'mic-close'));
      card.append(actions);
    }
    root.replaceChildren(card);
  }

  function request(): void {
    if (disposed || inFlight) return;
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
    } catch {
      inFlight = false;
      renderCard('denied');
      return;
    }
    pending.then(
      (stream) => {
        // Always release the microphone, even for a stale or disposed request.
        for (const track of stream.getTracks()) track.stop();
        if (seq !== requestSeq) return;
        inFlight = false;
        if (disposed) return;
        renderCard('granted');
        closeTimer = deps.setTimeout(() => {
          closeTimer = null;
          void closeThisTab();
        }, CLOSE_DELAY_MS);
      },
      () => {
        if (seq !== requestSeq) return;
        inFlight = false;
        if (disposed) return;
        renderCard('denied');
      },
    );
  }

  function dispose(): void {
    disposed = true;
    if (closeTimer !== null) deps.clearTimeout(closeTimer);
    closeTimer = null;
  }
  win.addEventListener('pagehide', dispose);
  win.addEventListener('beforeunload', dispose);

  request();
  return { request, dispose };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' && typeof chrome !== 'undefined') {
  bootMicPage({
    document: document as unknown as MicPageDeps['document'],
    window: window as unknown as MicPageDeps['window'],
    getUserMedia: navigator.mediaDevices?.getUserMedia
      ? () => navigator.mediaDevices.getUserMedia({ audio: true })
      : null,
    currentTabId: async () => (await chrome.tabs.getCurrent())?.id,
    removeTab: (id) => chrome.tabs.remove(id),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  });
}
