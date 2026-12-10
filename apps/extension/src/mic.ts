// SPDX-License-Identifier: AGPL-3.0-only
// An offscreen document cannot show the browser's microphone prompt, so the member answers it once on this page, opened
// by the member's own click when they turn meeting capture on (#7919). It records nothing: the stream is stopped at once,
// and the tab closes automatically after permission is granted so focus returns to the meeting tab.
// Its words come from strings.ts, like the popup's (English for an English browser, Vietnamese otherwise).
import { T } from './strings.ts';

const root = document.getElementById('root') as HTMLElement | null;
document.title = T.micTitle;

type MicViewState = 'waiting' | 'granted' | 'denied';

function renderCard(state: MicViewState): HTMLParagraphElement | null {
  if (!root) return null;
  const card = document.createElement('div');
  card.className = 'connected-card';

  const logo = document.createElement('img');
  logo.className = 'connected-logo';
  logo.src = 'icons/icon-48.png';
  logo.alt = '';
  logo.width = 48;
  logo.height = 48;

  const badge = document.createElement('span');
  badge.className = `status-badge ${state === 'granted' ? 'badge-success' : state === 'denied' ? 'badge-danger' : 'badge-warn'}`;
  badge.textContent = state === 'granted' ? T.micStatusOk : state === 'denied' ? T.micStatusDenied : T.micStatusWaiting;

  const heading = document.createElement('h1');
  heading.id = 'heading';
  heading.textContent = T.micHeading;

  const status = document.createElement('p');
  status.id = 'status';
  status.className = state === 'denied' ? 'connected-body error' : 'connected-body';
  status.textContent = state === 'granted' ? T.micDone : state === 'denied' ? T.micDenied : T.micPrompt;

  card.append(logo, badge, heading, status);
  let countdown: HTMLParagraphElement | null = null;
  if (state === 'granted') {
    countdown = document.createElement('p');
    countdown.id = 'close-countdown';
    countdown.className = 'countdown';
    countdown.setAttribute('role', 'status');
    countdown.textContent = T.connectedCountdown.replace('{seconds}', '1');
    card.append(countdown);
  }
  root.replaceChildren(card);
  return countdown;
}

async function closeThisTab(): Promise<void> {
  const tab = await chrome.tabs.getCurrent();
  if (tab?.id !== undefined) await chrome.tabs.remove(tab.id);
}

// Framed by another page: render nothing and never request media devices.
if (window.top === window) {
  renderCard('waiting');
  navigator.mediaDevices
    .getUserMedia({ audio: true })
    .then((stream) => {
      for (const track of stream.getTracks()) track.stop();
      renderCard('granted');
      setTimeout(() => {
        void closeThisTab().catch(() => undefined);
      }, 1600);
    })
    .catch(() => {
      renderCard('denied');
    });
}
