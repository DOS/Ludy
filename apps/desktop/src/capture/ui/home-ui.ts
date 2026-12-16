// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Desktop Home window DOM controller (ludy-desktop://ui/home.html, #8280/#8420/#8536).
import type {
  HomeAction,
  HomeAgendaPrep,
  HomeMacPermissions,
  HomeRecentMeeting,
  HomeRecentMeetingStatus,
  HomeUpcomingEvent,
  HomeViewState,
} from './home-model.ts';

type MacSettingsTarget = 'microphone' | 'audio-capture';

interface HomeBridge {
  homeInit(): Promise<HomeViewState | null>;
  homeAction(id: string): Promise<boolean>;
  homeRefreshAgenda(): Promise<unknown>;
  homeRefreshRecent?: () => Promise<unknown>;
  homeRecordEvent(eventId: string): Promise<boolean>;
  homeOpenPrepMeeting?(meetingId: string): Promise<boolean>;
  homeOpenRecentMeeting(meetingId: string): Promise<boolean>;
  homeRefreshPermissions(): Promise<unknown>;
  homeRequestMacMic(): Promise<boolean>;
  homeOpenMacSettings(target: MacSettingsTarget): Promise<boolean>;
  onHomeState(cb: (state: HomeViewState) => void): () => void;
}

/** Drops non-actionable updater-off developer lines from the Home status list when other status info exists. */
export function visibleHomeStatusLines(lines: readonly string[]): string[] {
  const filtered = lines.filter((line) => !line.startsWith('Tự cập nhật: tắt'));
  return filtered.length > 0 ? filtered : [...lines];
}

export interface HomeDomElements {
  readonly dot: { dataset: Record<string, string | undefined> } | null;
  readonly statusSection: { setAttribute(name: string, value: string): void } | null;
  readonly statusList: HTMLElement;
  readonly primaryBox: HTMLElement;
  readonly secondaryBox: HTMLElement;
  readonly upcomingSection?: HTMLElement | null;
  readonly upcomingList?: HTMLElement | null;
  readonly upcomingEmpty?: HTMLElement | null;
  readonly recentSection?: HTMLElement | null;
  readonly recentList?: HTMLElement | null;
  readonly recentRefreshBtn?: HTMLButtonElement | null;
  readonly macPermsSection?: HTMLElement | null;
  readonly macPermsList?: HTMLElement | null;
}

export interface HomeCallbacks {
  onAction: (id: string) => void;
  onRecordEvent?: (eventId: string) => void;
  onOpenPrepMeeting?: (meetingId: string) => void;
  onOpenRecentMeeting?: (meetingId: string) => void;
  onRequestMacMic?: () => void;
  onOpenMacSettings?: (target: MacSettingsTarget) => void;
}

function formatClock(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatEventMeta(event: HomeUpcomingEvent): string {
  const start = formatClock(event.startsAt);
  const end = formatClock(event.endsAt);
  const timeRange = start && end ? `${start} - ${end}` : start || end;
  if (timeRange && event.joinHost) return `${timeRange} • ${event.joinHost}`;
  return timeRange || event.joinHost || '';
}

function formatDurationVi(lengthSeconds: number): string {
  if (!Number.isFinite(lengthSeconds) || lengthSeconds <= 0) return '';
  if (lengthSeconds < 60) return `${Math.round(lengthSeconds)} giây`;
  const mins = Math.round(lengthSeconds / 60);
  if (mins < 60) return `${mins} phút`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} giờ ${remMins} phút` : `${hours} giờ`;
}

function formatRecentMeta(item: HomeRecentMeeting): string {
  const parts: string[] = [];
  if (item.recordedAtMs > 0) {
    const date = new Date(item.recordedAtMs);
    if (!Number.isNaN(date.getTime())) {
      parts.push(
        date.toLocaleString([], {
          day: '2-digit',
          month: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        }),
      );
    }
  }
  const duration = formatDurationVi(item.lengthSeconds);
  if (duration) parts.push(duration);
  return parts.join(' • ');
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

function formatShortDate(raw: string): string {
  if (!raw) return '';
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (ymd) return `${ymd[3]}/${ymd[2]}`;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw.trim().slice(0, 16);
  return date.toLocaleDateString([], { day: '2-digit', month: '2-digit' });
}

function buildPrepCard(
  prep: HomeAgendaPrep,
  collapsedAgendaIds: Set<string>,
  onOpenPrepMeeting: ((meetingId: string) => void) | undefined,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
): HTMLElement {
  const card = doc.createElement('div');
  card.className = 'home-prep-card';
  card.dataset.agendaId = prep.agendaId;

  const isCollapsed = collapsedAgendaIds.has(prep.agendaId);

  const toggle = doc.createElement('button');
  toggle.type = 'button';
  toggle.className = 'home-prep-toggle';
  toggle.dataset.prepToggleId = prep.agendaId;
  toggle.setAttribute?.('aria-expanded', isCollapsed ? 'false' : 'true');

  const toggleLabel = doc.createElement('span');
  toggleLabel.className = 'home-prep-heading';
  toggleLabel.textContent = 'Chuẩn bị họp';
  toggle.appendChild(toggleLabel);

  const prevDate = formatShortDate(prep.previousMeetingDate);
  const prevMeta = doc.createElement('span');
  prevMeta.className = 'home-prep-meta';
  prevMeta.textContent = prevDate ? `${prep.previousMeetingTitle} · ${prevDate}` : prep.previousMeetingTitle;
  toggle.appendChild(prevMeta);

  const body = doc.createElement('div');
  body.className = 'home-prep-body';
  body.classList.toggle('hidden', isCollapsed);

  toggle.addEventListener('click', () => {
    const nextCollapsed = !collapsedAgendaIds.has(prep.agendaId);
    if (nextCollapsed) collapsedAgendaIds.add(prep.agendaId);
    else collapsedAgendaIds.delete(prep.agendaId);
    toggle.setAttribute?.('aria-expanded', nextCollapsed ? 'false' : 'true');
    body.classList.toggle('hidden', nextCollapsed);
  });

  if (prep.openActions.length > 0) {
    const section = doc.createElement('div');
    section.className = 'home-prep-section';

    const label = doc.createElement('span');
    label.className = 'home-prep-label';
    label.textContent = 'Việc còn dở';
    section.appendChild(label);

    const ul = doc.createElement('ul');
    ul.className = 'home-prep-list';
    for (const action of prep.openActions.slice(0, 3)) {
      const itemLi = doc.createElement('li');
      itemLi.className = 'home-prep-row';

      const text = doc.createElement('span');
      text.className = 'home-prep-text';
      text.textContent = action.title;
      itemLi.appendChild(text);

      if (action.dueDate) {
        const due = doc.createElement('span');
        due.className = 'home-prep-due';
        due.textContent = `Hạn ${formatShortDate(action.dueDate)}`;
        itemLi.appendChild(due);
      }
      ul.appendChild(itemLi);
    }
    section.appendChild(ul);
    body.appendChild(section);
  }

  if (prep.decisions.length > 0) {
    const section = doc.createElement('div');
    section.className = 'home-prep-section';

    const label = doc.createElement('span');
    label.className = 'home-prep-label';
    label.textContent = 'Quyết định buổi trước';
    section.appendChild(label);

    const ul = doc.createElement('ul');
    ul.className = 'home-prep-list';
    for (const decision of prep.decisions.slice(0, 3)) {
      const itemLi = doc.createElement('li');
      itemLi.className = 'home-prep-row';

      const text = doc.createElement('span');
      text.className = 'home-prep-text';
      text.textContent = decision;
      itemLi.appendChild(text);

      ul.appendChild(itemLi);
    }
    section.appendChild(ul);
    body.appendChild(section);
  }

  const openBtn = doc.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'home-inline-btn home-prep-open';
  openBtn.textContent = 'Mở trên Ludy';
  openBtn.dataset.prepMeetingId = prep.previousMeetingId;
  openBtn.setAttribute?.('aria-label', `Mở trên Ludy: ${prep.previousMeetingTitle}`);
  openBtn.addEventListener('click', () => {
    onOpenPrepMeeting?.(prep.previousMeetingId);
  });
  body.appendChild(openBtn);

  card.appendChild(toggle);
  card.appendChild(body);
  return card;
}

function renderUpcoming(
  elements: HomeDomElements,
  state: HomeViewState,
  onRecordEvent: ((eventId: string) => void) | undefined,
  onOpenPrepMeeting: ((meetingId: string) => void) | undefined,
  collapsedAgendaIds: Set<string>,
  prevKey: string | null,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
): string {
  const section = elements.upcomingSection;
  const list = elements.upcomingList;
  if (!section || !list) return prevKey ?? '';

  const nextKey = JSON.stringify({
    agendaEnabled: state.agendaEnabled,
    canRecord: state.canRecord,
    upcomingEvents: state.upcomingEvents,
  });
  if (nextKey === prevKey) return prevKey;

  const active = doc.activeElement as (HTMLElement & { dataset?: Record<string, string | undefined> }) | null;
  const focusedEventId = active && list.contains(active) ? (active.dataset?.eventId ?? null) : null;

  section.classList.toggle('hidden', !state.agendaEnabled);
  list.textContent = '';
  if (!state.agendaEnabled) {
    elements.upcomingEmpty?.classList.toggle('hidden', true);
    return nextKey;
  }

  const isEmpty = state.upcomingEvents.length === 0;
  elements.upcomingEmpty?.classList.toggle('hidden', !isEmpty);
  let refocusTarget: HTMLButtonElement | null = null;

  for (const ev of state.upcomingEvents) {
    const li = doc.createElement('li');
    li.className = 'home-upcoming-item';

    const meta = doc.createElement('div');
    meta.className = 'home-upcoming-meta';

    const titleRow = doc.createElement('div');
    titleRow.className = 'home-upcoming-title-row';

    const title = doc.createElement('span');
    title.className = 'home-upcoming-title';
    title.textContent = ev.title;
    titleRow.appendChild(title);

    if (ev.imminent) {
      const badge = doc.createElement('span');
      badge.className = 'home-perm-badge home-imminent-badge';
      badge.dataset.tone = 'warn';
      badge.textContent = 'Sắp bắt đầu';
      titleRow.appendChild(badge);
    }
    meta.appendChild(titleRow);

    const detailText = formatEventMeta(ev);
    if (detailText) {
      const detail = doc.createElement('span');
      detail.className = 'hint home-upcoming-detail';
      detail.textContent = detailText;
      meta.appendChild(detail);
    }

    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'primary home-upcoming-btn';
    btn.textContent = 'Ghi cuộc họp này';
    btn.disabled = !state.canRecord;
    btn.dataset.eventId = ev.id;
    btn.setAttribute?.('aria-label', `Ghi cuộc họp ${ev.title}`);
    btn.addEventListener('click', () => {
      onRecordEvent?.(ev.id);
    });

    li.appendChild(meta);
    li.appendChild(btn);
    if (ev.prep) {
      li.appendChild(buildPrepCard(ev.prep, collapsedAgendaIds, onOpenPrepMeeting, doc));
    }
    list.appendChild(li);

    if (focusedEventId !== null && ev.id === focusedEventId && state.canRecord) {
      refocusTarget = btn;
    }
  }

  refocusTarget?.focus();
  return nextKey;
}

const RECENT_STATUS_SPECS: Record<
  HomeRecentMeetingStatus,
  { label: string; tone: 'neutral' | 'info' | 'ok' | 'danger' }
> = {
  uploaded: { label: 'Đã tải lên', tone: 'neutral' },
  processing: { label: 'Đang xử lý', tone: 'info' },
  completed: { label: 'Sẵn sàng', tone: 'ok' },
  error: { label: 'Lỗi', tone: 'danger' },
};

function renderRecentMeetings(
  elements: HomeDomElements,
  items: readonly HomeRecentMeeting[],
  recentRefreshing: boolean,
  onOpenRecentMeeting: ((meetingId: string) => void) | undefined,
  prevKey: string | null,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
): string {
  if (elements.recentRefreshBtn) {
    elements.recentRefreshBtn.setAttribute?.('aria-disabled', recentRefreshing ? 'true' : 'false');
    elements.recentRefreshBtn.setAttribute?.(
      'aria-label',
      recentRefreshing ? 'Đang kiểm tra trạng thái cuộc họp vừa ghi' : 'Làm mới trạng thái cuộc họp vừa ghi',
    );
    elements.recentRefreshBtn.textContent = recentRefreshing ? 'Đang kiểm tra...' : 'Làm mới';
  }
  const section = elements.recentSection;
  const list = elements.recentList;
  if (!section || !list) return prevKey ?? '';

  const nextKey = JSON.stringify(items);
  if (nextKey === prevKey) return prevKey;

  const active = doc.activeElement as (HTMLElement & { dataset?: Record<string, string | undefined> }) | null;
  const focusedMeetingId = active && list.contains(active) ? (active.dataset?.meetingId ?? null) : null;

  section.classList.toggle('hidden', items.length === 0);
  list.textContent = '';
  if (items.length === 0) return nextKey;

  let refocusTarget: HTMLButtonElement | null = null;
  for (const item of items) {
    const li = doc.createElement('li');
    li.className = 'home-recent-item';

    const meta = doc.createElement('div');
    meta.className = 'home-recent-meta';

    const title = doc.createElement('span');
    title.className = 'home-upcoming-title';
    title.textContent = item.title;
    meta.appendChild(title);

    const sub = doc.createElement('div');
    sub.className = 'home-recent-sub';

    const statusKey: HomeRecentMeetingStatus =
      item.status && Object.hasOwn(RECENT_STATUS_SPECS, item.status) ? item.status : 'uploaded';
    const statusSpec = RECENT_STATUS_SPECS[statusKey];
    const badge = doc.createElement('span');
    badge.className = 'home-perm-badge home-recent-badge';
    badge.dataset.status = statusKey;
    badge.dataset.tone = statusSpec.tone;
    badge.textContent = statusSpec.label;
    sub.appendChild(badge);

    const detailText = formatRecentMeta(item);
    if (detailText) {
      const detail = doc.createElement('span');
      detail.className = 'hint home-upcoming-detail home-recent-detail';
      detail.textContent = detailText;
      sub.appendChild(detail);
    }

    meta.appendChild(sub);

    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'home-recent-btn';
    btn.textContent = 'Mở biên bản trên web';
    btn.dataset.meetingId = item.meetingId;
    btn.setAttribute?.('aria-label', `Mở biên bản ${item.title} trên web`);
    btn.addEventListener('click', () => {
      onOpenRecentMeeting?.(item.meetingId);
    });

    li.appendChild(meta);
    li.appendChild(btn);
    list.appendChild(li);

    if (focusedMeetingId !== null && item.meetingId === focusedMeetingId) {
      refocusTarget = btn;
    }
  }

  refocusTarget?.focus();
  return nextKey;
}

interface PermRowSpec {
  label: string;
  badge: string;
  tone: 'ok' | 'warn' | 'neutral';
  hint?: string;
  action?: {
    id: string;
    label: string;
    onClick: () => void;
  };
}

function macPermissionRows(
  perms: HomeMacPermissions,
  callbacks: HomeCallbacks,
): PermRowSpec[] {
  const micRow: PermRowSpec = (() => {
    if (perms.microphone === 'granted') {
      return { label: 'Micro', badge: 'Đã cấp quyền', tone: 'ok' };
    }
    if (perms.microphone === 'not-determined') {
      return {
        label: 'Micro',
        badge: 'Chưa cấp quyền',
        tone: 'warn',
        action: {
          id: 'request-mic',
          label: 'Cấp quyền',
          onClick: () => callbacks.onRequestMacMic?.(),
        },
      };
    }
    return {
      label: 'Micro',
      badge: 'Cần bật quyền',
      tone: 'warn',
      hint: 'Bật Ludy Desktop trong Cài đặt hệ thống -> Quyền riêng tư & Bảo mật -> Micrô.',
      action: {
        id: 'open-mic-settings',
        label: 'Mở cài đặt',
        onClick: () => callbacks.onOpenMacSettings?.('microphone'),
      },
    };
  })();

  const audioRow: PermRowSpec = (() => {
    if (!perms.coreAudioSupported) {
      return {
        label: 'Âm thanh hệ thống',
        badge: 'Cần macOS 14.2+',
        tone: 'warn',
        hint: 'Phiên bản macOS này chưa hỗ trợ ghi âm thanh ứng dụng họp (chỉ ghi được Micro).',
      };
    }
    if (!perms.helperInstalled) {
      return {
        label: 'Âm thanh hệ thống',
        badge: 'Thiếu thành phần',
        tone: 'warn',
        hint: 'Chưa tìm thấy thành phần thu âm hệ thống Core Audio trong bản cài đặt.',
      };
    }
    return {
      label: 'Âm thanh hệ thống',
      badge: 'Hỏi khi ghi',
      tone: 'neutral',
      action: {
        id: 'open-audio-settings',
        label: 'Cài đặt',
        onClick: () => callbacks.onOpenMacSettings?.('audio-capture'),
      },
    };
  })();

  return [micRow, audioRow];
}

function renderMacPermissions(
  elements: HomeDomElements,
  perms: HomeMacPermissions | null,
  callbacks: HomeCallbacks,
  prevKey: string | null,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
): string {
  const section = elements.macPermsSection;
  const list = elements.macPermsList;
  if (!section || !list) return prevKey ?? '';

  const nextKey = JSON.stringify(perms);
  if (nextKey === prevKey) return prevKey;

  const active = doc.activeElement as (HTMLElement & { dataset?: Record<string, string | undefined> }) | null;
  const focusedPermAction = active && list.contains(active) ? (active.dataset?.permAction ?? null) : null;

  section.classList.toggle('hidden', perms === null);
  list.textContent = '';
  if (!perms) return nextKey;

  let refocusTarget: HTMLButtonElement | null = null;
  for (const row of macPermissionRows(perms, callbacks)) {
    const li = doc.createElement('li');
    li.className = 'home-perm-item';

    const header = doc.createElement('div');
    header.className = 'home-perm-row';

    const name = doc.createElement('span');
    name.className = 'home-perm-name';
    name.textContent = row.label;

    const badge = doc.createElement('span');
    badge.className = 'home-perm-badge';
    badge.dataset.tone = row.tone;
    badge.textContent = row.badge;

    header.appendChild(name);
    header.appendChild(badge);
    li.appendChild(header);

    if (row.hint) {
      const hint = doc.createElement('p');
      hint.className = 'hint home-perm-hint';
      hint.textContent = row.hint;
      li.appendChild(hint);
    }

    if (row.action) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'home-perm-btn';
      btn.textContent = row.action.label;
      btn.dataset.permAction = row.action.id;
      const runAction = row.action.onClick;
      btn.addEventListener('click', () => runAction());
      li.appendChild(btn);
      if (focusedPermAction !== null && row.action.id === focusedPermAction) {
        refocusTarget = btn;
      }
    }

    list.appendChild(li);
  }

  refocusTarget?.focus();
  return nextKey;
}

export function createHomeApplier(
  elements: HomeDomElements,
  handlers: ((id: string) => void) | HomeCallbacks,
  doc: Pick<Document, 'createElement' | 'activeElement'> = document,
): (state: HomeViewState | null) => void {
  const callbacks: HomeCallbacks = typeof handlers === 'function' ? { onAction: handlers } : handlers;
  let prevStatusKey: string | null = null;
  let prevPrimaryKey: string | null = null;
  let prevSecondaryKey: string | null = null;
  let prevUpcomingKey: string | null = null;
  let prevRecentKey: string | null = null;
  let prevMacPermsKey: string | null = null;
  const collapsedAgendaIds = new Set<string>();

  return (state: HomeViewState | null): void => {
    if (!state) return;
    if (elements.dot) elements.dot.dataset.state = state.icon;
    // Pause polite live announcements while the 1-second recording timer ticks so screen readers are not spammed.
    if (elements.statusSection) {
      elements.statusSection.setAttribute('aria-live', state.icon === 'recording' ? 'off' : 'polite');
    }
    const statusLines = visibleHomeStatusLines(state.statusLines);
    const nextStatusKey = JSON.stringify(statusLines);
    if (nextStatusKey !== prevStatusKey) {
      prevStatusKey = nextStatusKey;
      elements.statusList.textContent = '';
      for (const line of statusLines) {
        const li = doc.createElement('li');
        li.textContent = line;
        elements.statusList.appendChild(li);
      }
      if (elements.statusSection && 'classList' in elements.statusSection) {
        (elements.statusSection as HTMLElement).classList.toggle('hidden', statusLines.length === 0);
      }
    }
    prevPrimaryKey = renderButtons(elements.primaryBox, state.primaryActions, callbacks.onAction, prevPrimaryKey, doc);
    prevUpcomingKey = renderUpcoming(
      elements,
      state,
      callbacks.onRecordEvent,
      callbacks.onOpenPrepMeeting,
      collapsedAgendaIds,
      prevUpcomingKey,
      doc,
    );
    prevRecentKey = renderRecentMeetings(
      elements,
      state.recentMeetings ?? [],
      Boolean(state.recentRefreshing),
      callbacks.onOpenRecentMeeting,
      prevRecentKey,
      doc,
    );
    prevMacPermsKey = renderMacPermissions(elements, state.macPermissions, callbacks, prevMacPermsKey, doc);
    prevSecondaryKey = renderButtons(elements.secondaryBox, state.secondaryActions, callbacks.onAction, prevSecondaryKey, doc);
  };
}

export interface DisclosureElements {
  readonly toggle: {
    textContent: string | null;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
    addEventListener(type: string, cb: () => void): void;
  };
  readonly body: {
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    dataset?: Record<string, string | undefined>;
  };
  readonly label: string;
}

/** Wires a collapsible grid disclosure toggle, keeping aria-expanded and inert synchronized. */
export function bindDisclosureToggle(opts: DisclosureElements): (open?: boolean) => boolean {
  const { toggle, body, label } = opts;
  let isOpen = toggle.getAttribute('aria-expanded') !== 'false';
  const apply = (next = !isOpen): boolean => {
    isOpen = next;
    toggle.setAttribute('aria-expanded', next ? 'true' : 'false');
    toggle.textContent = next ? 'Thu gọn' : 'Mở rộng';
    toggle.setAttribute('aria-label', `${next ? 'Thu gọn' : 'Mở rộng'} ${label}`);
    if (body.dataset) body.dataset.open = next ? 'true' : 'false';
    else body.setAttribute('data-open', next ? 'true' : 'false');
    if (next) body.removeAttribute('inert');
    else body.setAttribute('inert', '');
    return isOpen;
  };
  apply(isOpen);
  toggle.addEventListener('click', () => {
    apply(!isOpen);
  });
  return apply;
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
  const upcomingSection = document.getElementById('home-upcoming');
  const upcomingList = document.getElementById('home-upcoming-list');
  const upcomingEmpty = document.getElementById('home-upcoming-empty');
  const upcomingRefresh = document.getElementById('home-upcoming-refresh');
  const upcomingToggle = document.getElementById('home-upcoming-toggle');
  const upcomingBody = document.getElementById('home-upcoming-body');
  const recentSection = document.getElementById('home-recent');
  const recentList = document.getElementById('home-recent-list');
  const recentRefresh = document.getElementById('home-recent-refresh') as HTMLButtonElement | null;
  const recentToggle = document.getElementById('home-recent-toggle');
  const recentBody = document.getElementById('home-recent-body');
  const macPermsSection = document.getElementById('home-mac-perms');
  const macPermsList = document.getElementById('home-mac-perms-list');
  const permsRefresh = document.getElementById('home-perms-refresh');
  const permsToggle = document.getElementById('home-perms-toggle');
  const macPermsBody = document.getElementById('home-mac-perms-body');
  if (!statusList || !primaryBox || !secondaryBox) return;

  if (upcomingToggle && upcomingBody) {
    bindDisclosureToggle({ toggle: upcomingToggle, body: upcomingBody, label: 'Cuộc họp sắp tới' });
  }
  if (recentToggle && recentBody) {
    bindDisclosureToggle({ toggle: recentToggle, body: recentBody, label: 'Cuộc họp vừa ghi gần đây' });
  }
  if (permsToggle && macPermsBody) {
    bindDisclosureToggle({ toggle: permsToggle, body: macPermsBody, label: 'Quyền ghi âm macOS' });
  }

  const applyState = createHomeApplier(
    {
      dot,
      statusSection,
      statusList,
      primaryBox,
      secondaryBox,
      upcomingSection,
      upcomingList,
      upcomingEmpty,
      recentSection,
      recentList,
      recentRefreshBtn: recentRefresh,
      macPermsSection,
      macPermsList,
    },
    {
      onAction: (id) => {
        void bridge.homeAction(id);
      },
      onRecordEvent: (eventId) => {
        void bridge.homeRecordEvent(eventId);
      },
      onOpenPrepMeeting: (meetingId) => {
        void bridge.homeOpenPrepMeeting?.(meetingId);
      },
      onOpenRecentMeeting: (meetingId) => {
        void bridge.homeOpenRecentMeeting(meetingId);
      },
      onRequestMacMic: () => {
        void bridge.homeRequestMacMic();
      },
      onOpenMacSettings: (target) => {
        void bridge.homeOpenMacSettings(target);
      },
    },
    document,
  );

  upcomingRefresh?.addEventListener('click', () => {
    void bridge.homeRefreshAgenda();
  });
  recentRefresh?.addEventListener('click', () => {
    if (recentRefresh.getAttribute('aria-disabled') === 'true') return;
    void bridge.homeRefreshRecent?.();
  });
  permsRefresh?.addEventListener('click', () => {
    void bridge.homeRefreshPermissions();
  });

  let receivedPushedState = false;
  bridge.onHomeState((state) => {
    receivedPushedState = true;
    applyState(state);
  });
  void bridge.homeInit().then((state) => {
    if (!receivedPushedState) applyState(state);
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
