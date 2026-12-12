// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Desktop Home window DOM controller (ludy-desktop://ui/home.html, #8280).
import type { HomeAction, HomeViewState } from './home-model.ts';

interface HomeBridge {
  homeInit(): Promise<HomeViewState | null>;
  homeAction(id: string): Promise<boolean>;
  onHomeState(cb: (state: HomeViewState) => void): () => void;
}

export interface HomeDomElements {
  readonly dot: { dataset: Record<string, string | undefined> } | null;
  readonly statusSection: { setAttribute(name: string, value: string): void } | null;
  readonly statusList: HTMLElement;
  readonly primaryBox: HTMLElement;
  readonly secondaryBox: HTMLElement;
}

function renderButtons(
  container: HTMLElement,
  items: readonly HomeAction[],
  onAction: (id: string) => void,
  prevKey: string | null,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
): string {
  const nextKey = JSON.stringify(items);
  if (nextKey === prevKey) return prevKey;

  const active = doc.activeElement as (HTMLElement & { dataset?: Record<string, string | undefined> }) | null;
  const focusedActionId = active && container.contains(active) ? (active.dataset?.actionId ?? null) : null;

  container.textContent = '';
  let refocusTarget: HTMLButtonElement | null = null;
  for (const item of items) {
    const btn = doc.createElement('button');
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
    if (focusedActionId !== null && item.id === focusedActionId && item.enabled) {
      refocusTarget = btn;
    }
  }
  container.classList.toggle('hidden', items.length === 0);
  refocusTarget?.focus();
  return nextKey;
}

export function createHomeApplier(
  elements: HomeDomElements,
  onAction: (id: string) => void,
  doc: Pick<Document, 'createElement' | 'activeElement'> = document,
): (state: HomeViewState | null) => void {
  let prevStatusKey: string | null = null;
  let prevPrimaryKey: string | null = null;
  let prevSecondaryKey: string | null = null;

  return (state: HomeViewState | null): void => {
    if (!state) return;
    if (elements.dot) elements.dot.dataset.state = state.icon;
    // Pause polite live announcements while the 1-second recording timer ticks so screen readers are not spammed.
    if (elements.statusSection) {
      elements.statusSection.setAttribute('aria-live', state.icon === 'recording' ? 'off' : 'polite');
    }
    const nextStatusKey = JSON.stringify(state.statusLines);
    if (nextStatusKey !== prevStatusKey) {
      prevStatusKey = nextStatusKey;
      elements.statusList.textContent = '';
      for (const line of state.statusLines) {
        const li = doc.createElement('li');
        li.textContent = line;
        elements.statusList.appendChild(li);
      }
    }
    prevPrimaryKey = renderButtons(elements.primaryBox, state.primaryActions, onAction, prevPrimaryKey, doc);
    prevSecondaryKey = renderButtons(elements.secondaryBox, state.secondaryActions, onAction, prevSecondaryKey, doc);
  };
}

export function bootHomeUi(): void {
  const bridge = (window as unknown as { ludyDesktopBridge?: HomeBridge }).ludyDesktopBridge;
  if (!bridge) return;

  const heading = document.getElementById('home-heading');
  const dot = document.getElementById('home-dot');
  const statusSection = document.getElementById('home-status');
  const statusList = document.getElementById('home-status-list');
  const primaryBox = document.getElementById('home-primary-actions');
  const secondaryBox = document.getElementById('home-secondary-actions');
  if (!statusList || !primaryBox || !secondaryBox) return;

  const applyState = createHomeApplier(
    { dot, statusSection, statusList, primaryBox, secondaryBox },
    (id: string) => {
      void bridge.homeAction(id);
    },
    document,
  );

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
