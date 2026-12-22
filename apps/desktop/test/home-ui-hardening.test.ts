// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Desktop Home UI: disclosure focus rescue, IPC validation, render caps, clipboard guard, locale fallbacks, ticker/shortcut isolation (#11237).
import { describe, expect, it } from 'vitest';
import type { HomeAgendaPrep, HomeUpcomingEvent, HomeViewState } from '../src/capture/ui/home-model.ts';
import {
  MAX_ACTIONS,
  MAX_COLLAPSED_AGENDA_IDS,
  MAX_RECENT_MEETINGS,
  MAX_STATUS_LINES,
  MAX_UPCOMING_EVENTS,
  bindDisclosureToggle,
  bindHomeKeyboardShortcuts,
  bootHomeUi,
  buildPrepCard,
  createHomeApplier,
  createVisibilityCountdownTicker,
  normalizeHomeViewStateLocal,
  safeRenderKeyLocal,
} from '../src/capture/ui/home-ui.ts';

interface FakeElement {
  id: string;
  tagName: string;
  type: string;
  disabled: boolean;
  isConnected: boolean;
  className: string;
  dataset: Record<string, string | undefined>;
  attrs: Record<string, string>;
  children: FakeElement[];
  listeners: Record<string, Array<(ev?: unknown) => void>>;
  hidden: boolean;
  focusedCount: number;
  textContent: string;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  classList: { toggle(name: string, force?: boolean): void; contains(name: string): boolean };
  appendChild(child: FakeElement): FakeElement;
  contains(node: unknown): boolean;
  addEventListener(event: string, fn: (ev?: unknown) => void): void;
  removeEventListener(event: string, fn: (ev?: unknown) => void): void;
  focus(): void;
}

function createFakeDom() {
  const byId = new Map<string, FakeElement>();
  const docListeners: Record<string, Array<(ev?: unknown) => void>> = {};
  const winListeners: Record<string, Array<(ev?: unknown) => void>> = {};

  const makeEl = (tag: string, id = ''): FakeElement => {
    let text = '';
    const el: FakeElement = {
      id,
      tagName: tag.toUpperCase(),
      type: '',
      disabled: false,
      isConnected: true,
      className: '',
      dataset: {},
      attrs: {},
      children: [],
      listeners: {},
      hidden: false,
      focusedCount: 0,
      get textContent(): string {
        return text;
      },
      set textContent(v: string) {
        text = v;
        if (v === '') {
          if (doc.activeElement && el.contains(doc.activeElement)) doc.activeElement = null;
          el.children = [];
        }
      },
      setAttribute(name: string, value: string) {
        el.attrs[name] = value;
      },
      getAttribute(name: string): string | null {
        return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null;
      },
      removeAttribute(name: string) {
        delete el.attrs[name];
      },
      classList: {
        toggle(name: string, force?: boolean) {
          if (name === 'hidden') el.hidden = Boolean(force);
        },
        contains(name: string) {
          return name === 'hidden' && el.hidden;
        },
      },
      appendChild(child: FakeElement) {
        el.children.push(child);
        return child;
      },
      contains(node: unknown): boolean {
        return el === node || el.children.some((c) => c.contains(node));
      },
      addEventListener(event: string, fn: (ev?: unknown) => void) {
        (el.listeners[event] ??= []).push(fn);
      },
      removeEventListener(event: string, fn: (ev?: unknown) => void) {
        const list = el.listeners[event];
        if (list) el.listeners[event] = list.filter((cb) => cb !== fn);
      },
      focus() {
        el.focusedCount += 1;
        doc.activeElement = el;
      },
    };
    if (id) byId.set(id, el);
    return el;
  };

  const doc = {
    hidden: false,
    readyState: 'complete',
    activeElement: null as FakeElement | null,
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => byId.get(id) ?? null,
    addEventListener: (event: string, fn: (ev?: unknown) => void) => {
      (docListeners[event] ??= []).push(fn);
    },
    removeEventListener: (event: string, fn: (ev?: unknown) => void) => {
      const list = docListeners[event];
      if (list) docListeners[event] = list.filter((cb) => cb !== fn);
    },
  };

  const elements = {
    heading: makeEl('h1', 'home-heading'),
    dot: makeEl('span', 'home-dot'),
    statusSection: makeEl('section', 'home-status'),
    statusList: makeEl('ul', 'home-status-list'),
    primaryBox: makeEl('section', 'home-primary-actions'),
    secondaryBox: makeEl('section', 'home-secondary-actions'),
    upcomingSection: makeEl('section', 'home-upcoming'),
    upcomingList: makeEl('ul', 'home-upcoming-list'),
    upcomingEmpty: makeEl('p', 'home-upcoming-empty'),
    upcomingRefresh: makeEl('button', 'home-upcoming-refresh'),
    upcomingToggle: makeEl('button', 'home-upcoming-toggle'),
    upcomingBody: makeEl('div', 'home-upcoming-body'),
    recentSection: makeEl('section', 'home-recent'),
    recentFilters: makeEl('div', 'home-recent-filters'),
    recentList: makeEl('ul', 'home-recent-list'),
    recentEmpty: makeEl('p', 'home-recent-empty'),
    recentRefresh: makeEl('button', 'home-recent-refresh'),
    recentToggle: makeEl('button', 'home-recent-toggle'),
    recentBody: makeEl('div', 'home-recent-body'),
    macPermsSection: makeEl('section', 'home-mac-perms'),
    macPermsList: makeEl('ul', 'home-mac-perms-list'),
    permsRefresh: makeEl('button', 'home-perms-refresh'),
    permsToggle: makeEl('button', 'home-perms-toggle'),
    macPermsBody: makeEl('div', 'home-mac-perms-body'),
  };

  const win = {
    ludyDesktopBridge: undefined as unknown,
    addEventListener: (event: string, fn: (ev?: unknown) => void) => {
      (winListeners[event] ??= []).push(fn);
    },
    removeEventListener: (event: string, fn: (ev?: unknown) => void) => {
      const list = winListeners[event];
      if (list) winListeners[event] = list.filter((cb) => cb !== fn);
    },
    dispatch: (event: string, payload?: unknown) => {
      for (const cb of (winListeners[event] ?? []).slice()) cb(payload);
    },
  };

  return { doc, win, elements, docListeners, winListeners };
}

function walk(node: FakeElement): FakeElement[] {
  return [node, ...node.children.flatMap(walk)];
}

function makeBaseState(over: Partial<HomeViewState> = {}): HomeViewState {
  return {
    icon: 'signed-in',
    statusLines: ['Đã đăng nhập (org-a)'],
    primaryActions: [{ id: 'record', label: 'Bắt đầu ghi', enabled: true, tone: 'primary' }],
    secondaryActions: [{ id: 'quit', label: 'Thoát', enabled: true, tone: 'secondary' }],
    agendaEnabled: true,
    upcomingEvents: [],
    recentMeetings: [],
    recentRefreshing: false,
    canRecord: true,
    macPermissions: null,
    ...over,
  };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

type FakeDom = ReturnType<typeof createFakeDom>;
type DocArg = Pick<Document, 'createElement' | 'activeElement'>;

function applierFor(env: FakeDom, callbacks: Parameters<typeof createHomeApplier>[1] = () => undefined) {
  const e = env.elements;
  return createHomeApplier(
    {
      dot: e.dot,
      statusSection: e.statusSection,
      statusList: e.statusList as unknown as HTMLElement,
      primaryBox: e.primaryBox as unknown as HTMLElement,
      secondaryBox: e.secondaryBox as unknown as HTMLElement,
      upcomingSection: e.upcomingSection as unknown as HTMLElement,
      upcomingList: e.upcomingList as unknown as HTMLElement,
      upcomingEmpty: e.upcomingEmpty as unknown as HTMLElement,
      recentSection: e.recentSection as unknown as HTMLElement,
      recentFilters: e.recentFilters as unknown as HTMLElement,
      recentList: e.recentList as unknown as HTMLElement,
      recentEmpty: e.recentEmpty as unknown as HTMLElement,
      macPermsSection: e.macPermsSection as unknown as HTMLElement,
      macPermsList: e.macPermsList as unknown as HTMLElement,
    },
    callbacks,
    env.doc as unknown as DocArg,
    () => Date.parse('2026-12-22T02:00:00.000Z'),
  );
}

function makePrep(agendaId: string): HomeAgendaPrep {
  return {
    agendaId,
    previousMeetingId: `m-${agendaId}`,
    previousMeetingTitle: 'Họp tuần',
    previousMeetingDate: '2026-12-15',
    openActions: [{ title: 'Gửi báo giá', dueDate: '2026-12-30' }],
    decisions: ['Chốt giá'],
  } as unknown as HomeAgendaPrep;
}

function makeEvent(i: number, prep?: HomeAgendaPrep): HomeUpcomingEvent {
  return {
    id: `ev-${i}`,
    title: `Sự kiện ${i}`,
    joinHost: null,
    startsAt: '2026-12-22T09:00:00+07:00',
    endsAt: '2026-12-22T10:00:00+07:00',
    ...(prep ? { prep } : {}),
  } as unknown as HomeUpcomingEvent;
}

describe('home-ui.ts hardening (#11237)', () => {
  it('disclosure: wires aria-controls, syncs aria-hidden + inert, rescues focus and ignores post-dispose calls', () => {
    const env = createFakeDom();
    const toggle = env.elements.upcomingToggle;
    const body = env.elements.upcomingBody;
    const inner = env.doc.createElement('button');
    body.appendChild(inner);
    toggle.setAttribute('aria-expanded', 'true');
    const handle = bindDisclosureToggle({
      toggle: toggle as never,
      body: body as never,
      label: 'Cuộc họp sắp tới',
      getActiveElement: () => env.doc.activeElement,
    });
    expect(toggle.getAttribute('aria-controls')).toBe('home-upcoming-body');
    expect(body.getAttribute('aria-hidden')).toBeNull();

    inner.focus();
    expect(handle(false)).toBe(false);
    expect(env.doc.activeElement).toBe(toggle);
    expect(body.getAttribute('aria-hidden')).toBe('true');
    expect(body.getAttribute('inert')).toBe('');

    expect(handle(true)).toBe(true);
    expect(body.getAttribute('aria-hidden')).toBeNull();
    expect(body.getAttribute('inert')).toBeNull();

    handle.dispose();
    expect(handle(false)).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    // An existing valid aria-controls is kept; a whitespace id is never wired.
    const t2 = env.doc.createElement('button');
    t2.setAttribute('aria-controls', 'custom-region');
    const b2 = env.doc.createElement('div');
    b2.id = 'other-body';
    bindDisclosureToggle({ toggle: t2 as never, body: b2 as never, label: 'x', getActiveElement: () => null });
    expect(t2.getAttribute('aria-controls')).toBe('custom-region');
    const t3 = env.doc.createElement('button');
    const b3 = env.doc.createElement('div');
    b3.id = '  ';
    bindDisclosureToggle({ toggle: t3 as never, body: b3 as never, label: 'x', getActiveElement: () => null });
    expect(t3.getAttribute('aria-controls')).toBeNull();
  });

  it('prep card collapse: aria-controls, aria-hidden + inert, focus rescue and bounded collapsedAgendaIds', () => {
    const env = createFakeDom();
    const collapsed = new Set<string>();
    for (let i = 0; i < MAX_COLLAPSED_AGENDA_IDS + 20; i += 1) collapsed.add(`old-${i}`);
    const card = buildPrepCard(makePrep('a 1/x'), collapsed, undefined, env.doc as unknown as DocArg, Date.now()) as unknown as FakeElement;
    const nodes = walk(card);
    const toggle = nodes.find((n) => n.className === 'home-prep-toggle')!;
    const body = nodes.find((n) => n.className === 'home-prep-body')!;
    const copyBtn = nodes.find((n) => n.className.includes('home-prep-copy'))!;
    expect(body.id).toMatch(/^home-prep-body-a-1-x-[0-9a-z]+$/);
    const otherCard = buildPrepCard(makePrep('a-1-x'), new Set(), undefined, env.doc as unknown as DocArg, Date.now()) as unknown as FakeElement;
    const otherBody = walk(otherCard).find((n) => n.className === 'home-prep-body')!;
    expect(otherBody.id).not.toBe(body.id);
    expect(toggle.getAttribute('aria-controls')).toBe(body.id);

    copyBtn.focus();
    toggle.listeners.click?.[0]?.();
    expect(env.doc.activeElement).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(body.getAttribute('aria-hidden')).toBe('true');
    expect(body.getAttribute('inert')).toBe('');
    expect(collapsed.size).toBeLessThanOrEqual(MAX_COLLAPSED_AGENDA_IDS);
    expect(collapsed.has('a 1/x')).toBe(true);

    toggle.listeners.click?.[0]?.();
    expect(body.getAttribute('aria-hidden')).toBeNull();
    expect(body.getAttribute('inert')).toBeNull();

    // Null/non-object prep never throws and yields an empty hidden card.
    for (const bad of [null, 'x', 42, []]) {
      expect(() =>
        buildPrepCard(bad as unknown as HomeAgendaPrep, new Set(), undefined, env.doc as unknown as DocArg, Date.now()),
      ).not.toThrow();
    }
  });

  it('detached copy button refuses to write stale prep text to the clipboard', async () => {
    const env = createFakeDom();
    const writes: string[] = [];
    const card = buildPrepCard(makePrep('a1'), new Set(), undefined, env.doc as unknown as DocArg, Date.now(), async (text) => {
      writes.push(text);
    }) as unknown as FakeElement;
    const copyBtn = walk(card).find((n) => n.className.includes('home-prep-copy'))!;
    copyBtn.isConnected = false;
    copyBtn.listeners.click?.[0]?.();
    await flush();
    expect(writes).toEqual([]);
    expect(copyBtn.disabled).toBe(false);
    copyBtn.isConnected = true;
    copyBtn.listeners.click?.[0]?.();
    await flush();
    expect(writes).toHaveLength(1);
  });

  it('rejects malformed IPC states and survives partial, circular and BigInt payloads', () => {
    const env = createFakeDom();
    const apply = applierFor(env);
    for (const bad of [null, undefined, 'x', 1, [], [makeBaseState()]]) {
      expect(() => apply(bad as unknown as HomeViewState)).not.toThrow();
    }
    expect(env.elements.dot.dataset.state).toBeUndefined();
    expect(normalizeHomeViewStateLocal([])).toBeNull();

    const partial = { icon: 'signed-in', agendaEnabled: true, canRecord: true } as unknown as HomeViewState;
    expect(() => apply(partial)).not.toThrow();
    expect(env.elements.dot.dataset.state).toBe('signed-in');

    const withJunk = makeBaseState({
      primaryActions: [null, 'x', { id: 'record', label: 'Ghi', enabled: true, tone: 'primary' }] as never,
      upcomingEvents: [null, 3, makeEvent(1)] as never,
      recentMeetings: 'nope' as never,
    });
    expect(() => apply(withJunk)).not.toThrow();
    expect(env.elements.primaryBox.children).toHaveLength(1);
    expect(env.elements.upcomingList.children).toHaveLength(1);

    const circular: Record<string, unknown> = { id: 'loop', label: 'Vòng', enabled: true, tone: 'secondary' };
    circular.self = circular;
    const big = { id: 'big', label: 'Lớn', enabled: true, tone: 'secondary', n: BigInt(1) };
    expect(() => apply(makeBaseState({ secondaryActions: [circular, big] as never }))).not.toThrow();
    expect(env.elements.secondaryBox.children).toHaveLength(2);
    expect(safeRenderKeyLocal(circular)).not.toBe(safeRenderKeyLocal(circular));
    expect(safeRenderKeyLocal({ a: 1 })).toBe('{"a":1}');
  });

  it('caps upcoming, recent, action and status DOM renders', () => {
    const env = createFakeDom();
    const apply = applierFor(env);
    const many = <T,>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
    apply(
      makeBaseState({
        statusLines: many(MAX_STATUS_LINES + 10, (i) => `Dòng ${i}`),
        primaryActions: many(MAX_ACTIONS + 5, (i) => ({ id: `p${i}`, label: `P${i}`, enabled: true, tone: 'secondary' })) as never,
        secondaryActions: many(MAX_ACTIONS + 5, (i) => ({ id: `s${i}`, label: `S${i}`, enabled: true, tone: 'secondary' })) as never,
        upcomingEvents: many(MAX_UPCOMING_EVENTS + 25, (i) => makeEvent(i)),
        recentMeetings: many(MAX_RECENT_MEETINGS + 25, (i) => ({
          meetingId: `m${i}`,
          title: `Họp ${i}`,
          recordedAtMs: Date.parse('2026-12-20T02:00:00.000Z'),
          lengthSeconds: 600,
          status: 'completed',
        })) as never,
      }),
    );
    expect(env.elements.statusList.children).toHaveLength(MAX_STATUS_LINES);
    expect(env.elements.primaryBox.children).toHaveLength(MAX_ACTIONS);
    expect(env.elements.secondaryBox.children).toHaveLength(MAX_ACTIONS);
    expect(env.elements.upcomingList.children).toHaveLength(MAX_UPCOMING_EVENTS);
    expect(env.elements.recentList.children).toHaveLength(MAX_RECENT_MEETINGS);
  });

  it('org switch and disconnect reset render keys and notify onSessionReset once per transition', () => {
    const env = createFakeDom();
    let resets = 0;
    const apply = applierFor(env, {
      onAction: () => undefined,
      onSessionReset: () => {
        resets += 1;
      },
    });
    apply(makeBaseState({ statusLines: ['Đã đăng nhập (org-a)'], upcomingEvents: [makeEvent(1)] }));
    expect(resets).toBe(0);
    const firstRow = env.elements.upcomingList.children[0];
    apply(makeBaseState({ statusLines: ['Đã đăng nhập (org-b)'], upcomingEvents: [makeEvent(1)] }));
    expect(resets).toBe(1);
    // Same payload is fully re-rendered after the switch, so no prior-org node survives.
    expect(env.elements.upcomingList.children[0]).not.toBe(firstRow);
    apply(makeBaseState({ icon: 'signed-out', statusLines: ['Chưa đăng nhập'] }));
    apply(makeBaseState({ icon: 'signed-out', statusLines: ['Chưa đăng nhập'] }));
    expect(resets).toBe(2);
    expect(env.elements.upcomingList.children).toHaveLength(0);
  });

  it('falls back to UTC+7 HH:mm and DD/MM HH:mm when locale formatting throws', () => {
    const env = createFakeDom();
    const apply = applierFor(env);
    const origTime = Date.prototype.toLocaleTimeString;
    const origString = Date.prototype.toLocaleString;
    Date.prototype.toLocaleTimeString = () => {
      throw new RangeError('broken ICU');
    };
    Date.prototype.toLocaleString = () => {
      throw new RangeError('broken ICU');
    };
    try {
      expect(() =>
        apply(
          makeBaseState({
            upcomingEvents: [
              { ...makeEvent(1), startsAt: '2026-12-22T02:05:00Z', endsAt: '2026-12-22T03:30:00Z' } as HomeUpcomingEvent,
            ],
            recentMeetings: [
              {
                meetingId: 'm1',
                title: 'Họp',
                recordedAtMs: Date.parse('2026-12-20T17:45:00.000Z'),
                lengthSeconds: 120,
                status: 'completed',
              },
            ] as never,
          }),
        ),
      ).not.toThrow();
    } finally {
      Date.prototype.toLocaleTimeString = origTime;
      Date.prototype.toLocaleString = origString;
    }
    const upcomingText = walk(env.elements.upcomingList).map((n) => n.textContent).join('|');
    expect(upcomingText).toContain('09:05 - 10:30');
    const recentText = walk(env.elements.recentList).map((n) => n.textContent).join('|');
    expect(recentText).toContain('21/12 00:45');
  });

  it('ticker isolates throwing predicates and disposers so dispose always completes', () => {
    const cleared: unknown[] = [];
    let removed = false;
    const ticker = createVisibilityCountdownTicker({
      isHidden: () => false,
      hasUpcoming: () => true,
      onTick: () => undefined,
      addVisibilityListener: () => () => {
        removed = true;
        throw new Error('remove failed');
      },
      setIntervalFn: () => 7 as unknown as ReturnType<typeof setInterval>,
      clearIntervalFn: (id) => {
        cleared.push(id);
        throw new Error('clear failed');
      },
    });
    ticker.sync();
    expect(ticker.isRunning()).toBe(true);
    expect(() => ticker.dispose()).not.toThrow();
    expect(ticker.isRunning()).toBe(false);
    expect(cleared).toEqual([7]);
    expect(removed).toBe(true);

    let visCb: () => void = () => undefined;
    const throwing = createVisibilityCountdownTicker({
      isHidden: () => {
        throw new Error('hidden failed');
      },
      hasUpcoming: () => {
        throw new Error('upcoming failed');
      },
      onTick: () => undefined,
      addVisibilityListener: (cb) => {
        visCb = cb;
        return () => undefined;
      },
      setIntervalFn: () => 1 as unknown as ReturnType<typeof setInterval>,
      clearIntervalFn: () => undefined,
    });
    expect(() => throwing.sync()).not.toThrow();
    expect(() => visCb()).not.toThrow();
    expect(throwing.isRunning()).toBe(false);
    throwing.dispose();
  });

  it('keyboard shortcuts ignore malformed keys and isolate throwing handlers', () => {
    const holder: { cb: ((event: never) => void) | null } = { cb: null };
    const dispose = bindHomeKeyboardShortcuts({
      addKeydownListener: (cb) => {
        holder.cb = cb as never;
        return () => {
          holder.cb = null;
        };
      },
      isFilterBarVisible: () => true,
      onRefresh: () => {
        throw new Error('refresh failed');
      },
      onSelectFilter: () => {
        throw new Error('filter failed');
      },
    });
    const ev = (key: unknown, extra: Record<string, unknown> = {}) =>
      ({ key, preventDefault: () => undefined, ...extra }) as never;
    expect(() => holder.cb?.(ev(undefined, { ctrlKey: true }))).not.toThrow();
    expect(() => holder.cb?.(ev(42))).not.toThrow();
    expect(() => holder.cb?.(null as never)).not.toThrow();
    expect(() => holder.cb?.(ev('r', { metaKey: true }))).not.toThrow();
    expect(() => holder.cb?.(ev('F5'))).not.toThrow();
    expect(() => holder.cb?.(ev('2'))).not.toThrow();
    dispose();
    expect(holder.cb).toBeNull();
  });

  it('repeated bootHomeUi on one window disposes prior listeners before binding new ones', async () => {
    const g = globalThis as Record<string, unknown>;
    const hadWindow = 'window' in g;
    const hadDocument = 'document' in g;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      const env = createFakeDom();
      let subscriptions = 0;
      let unsubscribes = 0;
      const pushers: Array<(s: HomeViewState) => void> = [];
      env.win.ludyDesktopBridge = {
        homeInit: async () => [makeBaseState()],
        homeAction: async () => true,
        homeRefreshAgenda: async () => [],
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRefreshPermissions: async () => null,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        onHomeState: (cb: (s: HomeViewState) => void) => {
          subscriptions += 1;
          pushers.push(cb);
          return () => {
            unsubscribes += 1;
          };
        },
      };
      g.window = env.win;
      g.document = env.doc;
      bootHomeUi();
      await flush();
      // Array homeInit payload is rejected.
      expect(env.elements.dot.dataset.state).toBeUndefined();
      const clickCountAfterFirst = env.elements.upcomingRefresh.listeners.click?.length ?? 0;
      const keydownAfterFirst = env.winListeners.keydown?.length ?? 0;
      bootHomeUi();
      await flush();
      expect(subscriptions).toBe(2);
      expect(unsubscribes).toBe(1);
      expect(env.elements.upcomingRefresh.listeners.click?.length ?? 0).toBe(clickCountAfterFirst);
      expect(env.winListeners.keydown?.length ?? 0).toBe(keydownAfterFirst);
      expect(env.docListeners.visibilitychange?.length ?? 0).toBe(1);
      // Array pushes are ignored by the live instance.
      pushers[1]!([makeBaseState()] as unknown as HomeViewState);
      expect(env.elements.dot.dataset.state).toBeUndefined();
      pushers[1]!(makeBaseState());
      expect(env.elements.dot.dataset.state).toBe('signed-in');
      env.win.dispatch('pagehide');
      expect(unsubscribes).toBe(2);
    } finally {
      if (hadWindow) g.window = prevWindow;
      else delete g.window;
      if (hadDocument) g.document = prevDocument;
      else delete g.document;
    }
  });
});
