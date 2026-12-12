// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Desktop Home window DOM controller (ludy-desktop://ui/home.html, #8280).
import type { HomeAction, HomeViewState } from './home-model.ts';

interface HomeBridge {
  homeInit(): Promise<HomeViewState | null>;
  homeAction(id: string): Promise<boolean>;
  onHomeState(cb: (state: HomeViewState) => void): () => void;
}

function renderButtons(container: HTMLElement, items: readonly HomeAction[], onAction: (id: string) => void): void {
  container.textContent = '';
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = item.label;
    btn.disabled = !item.enabled;
    btn.dataset.actionId = item.id;
    if (item.tone === 'primary') btn.className = 'primary';
    else if (item.tone === 'danger') btn.className = 'stop';
    btn.addEventListener('click', () => {
      onAction(item.id);
    });
    container.appendChild(btn);
  }
  container.classList.toggle('hidden', items.length === 0);
}

export function bootHomeUi(): void {
  const bridge = (window as unknown as { ludyDesktopBridge?: HomeBridge }).ludyDesktopBridge;
  if (!bridge) return;

  const heading = document.getElementById('home-heading');
  const dot = document.getElementById('home-dot');
  const statusList = document.getElementById('home-status-list');
  const primaryBox = document.getElementById('home-primary-actions');
  const secondaryBox = document.getElementById('home-secondary-actions');
  if (!statusList || !primaryBox || !secondaryBox) return;

  const trigger = (id: string): void => {
    void bridge.homeAction(id);
  };

  const applyState = (state: HomeViewState | null): void => {
    if (!state) return;
    if (dot) dot.dataset.state = state.icon;
    statusList.textContent = '';
    for (const line of state.statusLines) {
      const li = document.createElement('li');
      li.textContent = line;
      statusList.appendChild(li);
    }
    renderButtons(primaryBox, state.primaryActions, trigger);
    renderButtons(secondaryBox, state.secondaryActions, trigger);
  };

  bridge.onHomeState((state) => applyState(state));
  void bridge.homeInit().then((state) => {
    applyState(state);
    heading?.focus();
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => bootHomeUi(), { once: true });
  } else {
    bootHomeUi();
  }
}
