// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Desktop Home UI hardening (#11690): invisible/variation-selector hygiene,
// raw scan cap, grapheme-safe truncation, getter/Proxy-safe IPC snapshots, safe render keys,
// bounded array loops, malformed keyboard shortcut guards, and focus-restore resilience.
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { HomeAgendaPrep, HomeUpcomingEvent, HomeViewState } from '../src/capture/ui/home-model.ts';
import {
  MAX_COLLAPSED_AGENDA_IDS,
  MAX_RAW_TEXT_SCAN,
  MAX_RENDER_SCAN,
  bindDisclosureToggle,
  bindHomeKeyboardShortcuts,
  bootHomeUi,
  buildPrepCard,
  cleanInlineTextLocal,
  createHomeApplier,
  createVisibilityCountdownTicker,
  defaultCopyPrepText,
  safeRead,
  safeStringifyKey,
  visibleHomeStatusLines,
  type HomeKeyboardShortcutEvent,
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

describe('home-ui.ts Unicode/grapheme hygiene and raw scan cap (#11690)', () => {
  it('stays self-contained with zero runtime imports, zero em dashes, and AGPL SPDX header', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/capture/ui/home-ui.ts', import.meta.url)), 'utf8');
    expect(src.split(/\r?\n/)[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(stripTypeScriptTypes(src, { mode: 'strip' })).not.toMatch(/^\s*import\b/m);
    expect(src).not.toContain('\u2014');
  });

  it('strips full \\p{Cf}, Braille blank, Mongolian Free Variation Selectors, non-emoji ZWJ, and variation-selector-only leftovers while preserving emoji ZWJ sequences', () => {
    const invisiblePayload =
      '\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B\u180C\u180D\u180E\u200B\u200C\u200D\u200E\u200F\u202A\u202E\u2060\u2066\u2069\u2800\u3164\uFEFF\uFFA0\uFFF9\uFFFA\uFFFB\u{E0000}\u{E0041}\u{E007F}';
    expect(cleanInlineTextLocal(invisiblePayload, 160)).toBe('');
    expect(cleanInlineTextLocal(`${invisiblePayload}Họp${invisiblePayload} tuần${invisiblePayload}`, 160)).toBe(
      'Họp tuần',
    );

    // Variation-selector-only leftovers (BMP FE00..FE0F and supplementary E0100..E01EF) become empty.
    expect(cleanInlineTextLocal('\uFE0F', 160)).toBe('');
    expect(cleanInlineTextLocal('\uFE00\uFE0E\uFE0F', 160)).toBe('');
    expect(cleanInlineTextLocal('\u{E0100}\u{E01EF}', 160)).toBe('');
    expect(cleanInlineTextLocal(' \u2800\u180B\uFE0F\u200B\u{E0101} ', 160)).toBe('');
    expect(cleanInlineTextLocal('\uFE0F\u200D\uFE0F', 160)).toBe('');

    // Valid emoji ZWJ sequences survive intact while non-emoji and repeated ZWJ are stripped.
    const family = '👨‍👩‍👧‍👦';
    const technologist = '👩🏽‍💻';
    const heartOnFire = '❤️‍🔥';
    const healthWorker = '👩‍⚕️';
    const rainbowFlag = '🏳️‍🌈';
    expect(
      cleanInlineTextLocal(`Nhóm ${family} ${technologist} ${heartOnFire} ${healthWorker} ${rainbowFlag}`, 160),
    ).toBe(`Nhóm ${family} ${technologist} ${heartOnFire} ${healthWorker} ${rainbowFlag}`);
    expect(cleanInlineTextLocal('\u200DA\u200DB\u200D', 160)).toBe('AB');
    expect(cleanInlineTextLocal('\u200D👨‍💻\u200D', 160)).toBe('👨‍💻');
    expect(cleanInlineTextLocal('👨\u200D\u200D💻', 160)).toBe('👨💻');
    expect(cleanInlineTextLocal('Họp\u200Dnhanh', 160)).toBe('Họpnhanh');
  });

  it('bounds raw input scanning to MAX_RAW_TEXT_SCAN without splitting surrogate pairs at the scan boundary', () => {
    expect(MAX_RAW_TEXT_SCAN).toBe(16_384);
    const trailingAfterCap = `${' '.repeat(MAX_RAW_TEXT_SCAN + 50)}late`;
    expect(cleanInlineTextLocal(trailingAfterCap, 160)).toBe('');

    const boundaryEmoji = `${'A'.repeat(MAX_RAW_TEXT_SCAN - 1)}🚀tail`;
    const cleanedBoundary = cleanInlineTextLocal(boundaryEmoji, MAX_RAW_TEXT_SCAN);
    expect(cleanedBoundary.isWellFormed()).toBe(true);
    expect(cleanedBoundary).toBe('A'.repeat(MAX_RAW_TEXT_SCAN - 1));
  });

  it('truncates on grapheme cluster boundaries with Intl.Segmenter and with the code-point fallback', () => {
    const assertGraphemeCases = () => {
      // ZWJ family emoji (7 code points) is never split mid-cluster.
      const familyCut = cleanInlineTextLocal('Hi 👨‍👩‍👧‍👦', 5);
      expect(familyCut).toBe('Hi');
      expect(familyCut).not.toContain('\u200D');
      expect(familyCut.isWellFormed()).toBe(true);
      expect(cleanInlineTextLocal('👨‍👩‍👧‍👦', 3)).toBe('');

      // Skin-tone modifier emoji (2 code points) is never split mid-cluster.
      expect(cleanInlineTextLocal('Hi 👍🏽', 4)).toBe('Hi');
      expect(cleanInlineTextLocal('Hi 👍🏽', 5)).toBe('Hi 👍🏽');

      // Combining mark cluster is never split mid-cluster.
      const combiningCut = cleanInlineTextLocal('Ax\u0301', 2);
      expect(combiningCut).toBe('A');
      expect(combiningCut).not.toContain('\u0301');

      // Regional indicator flag (2 code points) is never split into a half-flag.
      expect(cleanInlineTextLocal('A🇻🇳', 2)).toBe('A');
      expect(cleanInlineTextLocal('A🇻🇳', 3)).toBe('A🇻🇳');

      // Combining flood exceeding limit fails closed to empty.
      expect(cleanInlineTextLocal(`x${'\u0301'.repeat(500)}`, 10)).toBe('');
    };

    assertGraphemeCases();

    // Exercise the fallback path when Intl.Segmenter is unavailable.
    const intlObj = Intl as unknown as { Segmenter?: unknown };
    const prevSegmenterDesc = Object.getOwnPropertyDescriptor(intlObj, 'Segmenter');
    try {
      Object.defineProperty(intlObj, 'Segmenter', {
        configurable: true,
        writable: true,
        value: undefined,
      });
      assertGraphemeCases();
    } finally {
      if (prevSegmenterDesc) {
        Object.defineProperty(intlObj, 'Segmenter', prevSegmenterDesc);
      }
    }
  });
});

describe('home-ui.ts getter/Proxy-safe snapshots, safe render keys, and bounded renders (#11690)', () => {
  it('serializes circular refs, throwing getters, revoked Proxies, and BigInt safely in safeStringifyKey', () => {
    expect(safeRead(() => { throw new Error('boom'); }, 'fallback')).toBe('fallback');

    const cyclic: Record<string, unknown> = { id: 'a', count: 1n };
    cyclic.self = cyclic;
    const cyclicKey = safeStringifyKey(cyclic);
    expect(cyclicKey).toContain('[Circular]');
    expect(cyclicKey).toContain('BigInt(1)');
    expect(safeStringifyKey(1n)).not.toBe(safeStringifyKey('1'));
    expect(safeStringifyKey(1n)).not.toBe(safeStringifyKey(1));

    const throwingObj: Record<string, unknown> = { ok: 'yes' };
    Object.defineProperty(throwingObj, 'bad', {
      enumerable: true,
      get() {
        throw new Error('getter-boom');
      },
    });
    expect(safeStringifyKey(throwingObj)).toContain('[Throws]');
    expect(safeStringifyKey(throwingObj)).toContain('"yes"');

    const { proxy: revoked, revoke } = Proxy.revocable({ a: 1 }, {});
    revoke();
    expect(() => safeStringifyKey(revoked)).not.toThrow();
    expect(safeStringifyKey(revoked)).toBe('[UnreadableObject]');

    // Deterministic for identical plain objects and omits undefined object properties like JSON.stringify.
    expect(safeStringifyKey({ a: [1, 'x', null, undefined], b: true })).toBe(
      safeStringifyKey({ a: [1, 'x', null, undefined], b: true }),
    );
    expect(safeStringifyKey({ a: 1, omitted: undefined })).toBe(safeStringifyKey({ a: 1 }));
  });

  it('snapshots IPC HomeViewState once in apply() and survives throwing getters, Proxies, circular refs, BigInt, non-arrays, and oversized lists', async () => {
    const { doc, elements } = createFakeDom();
    const nowMs = Date.UTC(2026, 11, 18, 9, 0, 0);
    const apply = createHomeApplier(
      {
        dot: elements.dot,
        statusSection: elements.statusSection,
        statusList: elements.statusList as unknown as HTMLElement,
        primaryBox: elements.primaryBox as unknown as HTMLElement,
        secondaryBox: elements.secondaryBox as unknown as HTMLElement,
        upcomingSection: elements.upcomingSection as unknown as HTMLElement,
        upcomingList: elements.upcomingList as unknown as HTMLElement,
        upcomingEmpty: elements.upcomingEmpty as unknown as HTMLElement,
        recentSection: elements.recentSection as unknown as HTMLElement,
        recentFilters: elements.recentFilters as unknown as HTMLElement,
        recentList: elements.recentList as unknown as HTMLElement,
        recentEmpty: elements.recentEmpty as unknown as HTMLElement,
        recentRefreshBtn: elements.recentRefresh as unknown as HTMLButtonElement,
        macPermsSection: elements.macPermsSection as unknown as HTMLElement,
        macPermsList: elements.macPermsList as unknown as HTMLElement,
      },
      () => undefined,
      doc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      () => nowMs,
    );

    // 1. Single-read snapshot guarantee: each top-level getter is read once during apply(), and 0 times during subsequent queries/ticks.
    const readCounts: Record<string, number> = {};
    const base = makeBaseState({
      upcomingEvents: [
        {
          id: 'evt-1',
          title: 'Họp giao ban',
          startsAt: '2026-12-18T09:10:00Z',
          endsAt: '2026-12-18T09:40:00Z',
          joinHost: 'meet.google.com',
        },
      ],
      recentMeetings: [
        {
          meetingId: '11111111-1111-4111-8111-111111111111',
          title: 'Biên bản gần đây',
          recordedAtMs: nowMs - 60_000,
          lengthSeconds: 120,
          status: 'completed',
        },
      ],
      macPermissions: { microphone: 'granted', coreAudioSupported: true, helperInstalled: true },
    });
    const trackedState = new Proxy(base, {
      get(target, prop, receiver) {
        if (typeof prop === 'string') {
          readCounts[prop] = (readCounts[prop] ?? 0) + 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    apply(trackedState);
    for (const key of [
      'icon',
      'statusLines',
      'primaryActions',
      'secondaryActions',
      'agendaEnabled',
      'upcomingEvents',
      'recentMeetings',
      'recentRefreshing',
      'canRecord',
      'macPermissions',
    ]) {
      expect(readCounts[key]).toBe(1);
    }
    expect(apply.isSignedIn()).toBe(true);
    expect(apply.isAgendaEnabled()).toBe(true);
    expect(apply.hasUpcomingEvents()).toBe(true);
    expect(apply.hasRecentMeetings()).toBe(true);
    expect(apply.tickCountdowns(nowMs + 60_000)).toBe(true);
    expect(apply.selectRecentFilter('ready')).toBe(true);
    for (const key of Object.keys(readCounts)) {
      expect(readCounts[key]).toBe(1);
    }

    // 2. Revoked Proxy and primitive/array states are ignored cleanly without throwing or wiping prior state.
    const { proxy: revokedState, revoke } = Proxy.revocable(makeBaseState(), {});
    revoke();
    expect(() => apply(revokedState)).not.toThrow();
    expect(() => apply([] as unknown as HomeViewState)).not.toThrow();
    expect(() => apply('bad' as unknown as HomeViewState)).not.toThrow();
    expect(apply.isSignedIn()).toBe(true);

    // 3. Throwing getters on some fields, circular refs, BigInt extras, non-arrays, and null items never crash apply().
    const hostileEvent: Record<string, unknown> = {
      id: 'evt-ok',
      title: 'Họp an toàn',
      startsAt: '2026-12-18T09:15:00Z',
      endsAt: '2026-12-18T09:45:00Z',
      joinHost: 'meet.google.com',
      extraBigInt: 99n,
    };
    hostileEvent.self = hostileEvent;
    Object.defineProperty(hostileEvent, 'imminent', {
      enumerable: true,
      get() {
        throw new Error('imminent-boom');
      },
    });

    const hostilePerms: Record<string, unknown> = {
      microphone: 'granted',
      helperInstalled: true,
      extraBigInt: 42n,
    };
    hostilePerms.self = hostilePerms;
    Object.defineProperty(hostilePerms, 'coreAudioSupported', {
      enumerable: true,
      get() {
        throw new Error('coreAudio-boom');
      },
    });

    const hostileState: Record<string, unknown> = {
      icon: 'signed-in',
      statusLines: [null, 123, 'Đã đăng nhập (org-b)'],
      primaryActions: 'not-an-array',
      secondaryActions: [null, 'bad', { id: 'quit', label: 'Thoát', enabled: true, tone: 'secondary' }],
      agendaEnabled: true,
      upcomingEvents: [null, 42, hostileEvent],
      recentMeetings: { notAnArray: true },
      canRecord: true,
      macPermissions: hostilePerms,
    };
    Object.defineProperty(hostileState, 'recentRefreshing', {
      enumerable: true,
      get() {
        throw new Error('refreshing-boom');
      },
    });

    expect(() => apply(hostileState as unknown as HomeViewState)).not.toThrow();
    expect(elements.statusList.children.map((li) => li.textContent)).toEqual(['Đã đăng nhập (org-b)']);
    expect(elements.primaryBox.children).toHaveLength(0);
    expect(elements.secondaryBox.children).toHaveLength(1);
    expect(elements.upcomingList.children).toHaveLength(1);
    expect(elements.recentList.children).toHaveLength(0);
    expect(elements.macPermsList.children).toHaveLength(2);
    expect(() => apply.tickCountdowns(nowMs + 120_000)).not.toThrow();

    // 4. Oversized IPC arrays are capped at MAX_RENDER_SCAN so DOM cannot hang.
    const hugeEvents = Array.from({ length: MAX_RENDER_SCAN + 200 }, (_, i) => ({
      id: `evt-${i}`,
      title: `Họp ${i}`,
      startsAt: '2026-12-18T10:00:00Z',
      endsAt: '2026-12-18T10:30:00Z',
      joinHost: null,
    }));
    const hugeStatus = Array.from({ length: MAX_RENDER_SCAN + 200 }, (_, i) => `Trạng thái ${i}`);
    expect(visibleHomeStatusLines(hugeStatus)).toHaveLength(MAX_RENDER_SCAN);
    apply(
      makeBaseState({
        statusLines: hugeStatus,
        upcomingEvents: hugeEvents,
      }),
    );
    expect(elements.statusList.children).toHaveLength(MAX_RENDER_SCAN);
    expect(elements.upcomingList.children).toHaveLength(MAX_RENDER_SCAN);

    // 5. Direct buildPrepCard survives throwing getters, null items, and oversized arrays without wedging Copy.
    const hostilePrep: Record<string, unknown> = {
      agendaId: 'agenda-1',
      previousMeetingId: 'prev-1',
      previousMeetingTitle: 'Họp tuần trước',
      previousMeetingDate: '2026-12-11T09:00:00Z',
      openActions: [
        null,
        'bad',
        ...Array.from({ length: MAX_RENDER_SCAN + 50 }, (_, i) => ({
          title: `Việc ${i}`,
          dueDate: '2026-12-17',
        })),
      ],
      decisions: [null, 42, ...Array.from({ length: MAX_RENDER_SCAN + 50 }, (_, i) => `Quyết định ${i}`)],
    };
    Object.defineProperty(hostilePrep.openActions as unknown[], '0', {
      enumerable: true,
      get() {
        throw new Error('prep-action-boom');
      },
    });
    let copied = '';
    const prepCard = buildPrepCard(
      hostilePrep as unknown as HomeAgendaPrep,
      new Set<string>(),
      undefined,
      doc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      nowMs,
      async (text) => {
        copied = text;
      },
    ) as unknown as FakeElement;
    const copyBtn = walk(prepCard).find((n) => n.dataset.prepCopyId === 'agenda-1')!;
    expect(() => copyBtn.listeners.click?.[0]?.()).not.toThrow();
    await flush();
    expect(copied).toContain('Việc 0');
    expect(copied).toContain('Quyết định 0');
    expect(copied).not.toContain('Việc 3');

    // 6. Empty/invalid macPermissions shape fails closed to hidden (null) and non-boolean flags fail closed to false.
    apply(
      makeBaseState({
        macPermissions: {} as unknown as HomeViewState['macPermissions'],
        agendaEnabled: 'false' as unknown as boolean,
      }),
    );
    expect(elements.macPermsSection.hidden).toBe(true);
    expect(apply.isAgendaEnabled()).toBe(false);

    // 7. Vietnam UTC+7 midnight tick produces identical render key to next semantically equivalent state (preserves DOM identity).
    let midnightNowMs = Date.UTC(2026, 11, 17, 16, 59, 59); // 2026-12-17 23:59:59 ICT
    const midnightDom = createFakeDom();
    const midnightApply = createHomeApplier(
      {
        dot: midnightDom.elements.dot,
        statusSection: midnightDom.elements.statusSection,
        statusList: midnightDom.elements.statusList as unknown as HTMLElement,
        primaryBox: midnightDom.elements.primaryBox as unknown as HTMLElement,
        secondaryBox: midnightDom.elements.secondaryBox as unknown as HTMLElement,
        upcomingSection: midnightDom.elements.upcomingSection as unknown as HTMLElement,
        upcomingList: midnightDom.elements.upcomingList as unknown as HTMLElement,
        upcomingEmpty: midnightDom.elements.upcomingEmpty as unknown as HTMLElement,
      },
      () => undefined,
      midnightDom.doc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      () => midnightNowMs,
    );
    const midnightEvent = {
      id: 'evt-midnight',
      title: 'Họp sáng mai',
      startsAt: '2026-12-18T02:00:00Z',
      endsAt: '2026-12-18T02:30:00Z',
      joinHost: 'meet.google.com',
      countdown: { kind: 'upcoming' as const, label: 'Còn 9 giờ', tone: 'info' as const },
      prep: {
        agendaId: 'evt-midnight',
        previousMeetingId: 'prev-midnight',
        previousMeetingTitle: 'Họp tuần trước',
        previousMeetingDate: '2026-12-11T02:00:00Z',
        decisions: ['Chốt ngân sách'],
        openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-12-17' }],
      },
    };
    midnightApply(makeBaseState({ upcomingEvents: [midnightEvent] }));
    midnightNowMs = Date.UTC(2026, 11, 17, 17, 0, 0); // 2026-12-18 00:00:00 ICT
    expect(midnightApply.tickCountdowns()).toBe(true);
    const liAfterMidnightTick = midnightDom.elements.upcomingList.children[0];
    // Next semantically equivalent state push (same countdown/imminent, different status line) must keep exact same <li> node.
    midnightApply(
      makeBaseState({
        statusLines: ['Đã đăng nhập (org-a), đang ghi 00:01'],
        upcomingEvents: [midnightEvent],
      }),
    );
    expect(midnightDom.elements.upcomingList.children[0]).toBe(liAfterMidnightTick);
  });
});

describe('home-ui.ts bootHomeUi bridge guards, keyboard shortcut guards, and focus-restore resilience (#11690)', () => {
  it('handles throwing bridge getters, hostile pushed/init states, and throwing heading.focus() in bootHomeUi', async () => {
    const g = globalThis as Record<string, unknown>;
    const hasPrevWindow = Object.hasOwn(g, 'window');
    const hasPrevDocument = Object.hasOwn(g, 'document');
    const prevWindow = g.window;
    const prevDocument = g.document;

    try {
      // 1. Throwing window.ludyDesktopBridge getter fails safely without attaching listeners.
      const envThrowBridge = createFakeDom();
      Object.defineProperty(envThrowBridge.win, 'ludyDesktopBridge', {
        configurable: true,
        get() {
          throw new Error('bridge-getter-boom');
        },
      });
      g.window = envThrowBridge.win;
      g.document = envThrowBridge.doc;
      expect(() => bootHomeUi()).not.toThrow();
      expect(envThrowBridge.winListeners.keydown ?? []).toHaveLength(0);

      // 2. Throwing bridge.onHomeState / bridge.homeInit property getters fail safely without leaking listeners.
      const envThrowProp = createFakeDom();
      const badBridge: Record<string, unknown> = {};
      Object.defineProperty(badBridge, 'onHomeState', {
        get() {
          throw new Error('onHomeState-getter-boom');
        },
      });
      envThrowProp.win.ludyDesktopBridge = badBridge;
      g.window = envThrowProp.win;
      g.document = envThrowProp.doc;
      expect(() => bootHomeUi()).not.toThrow();
      expect(envThrowProp.winListeners.keydown ?? []).toHaveLength(0);

      // 3. Throwing heading.focus() and hostile Proxy state in onHomeState/homeInit never crash boot or push listener.
      const envFocusBoom = createFakeDom();
      let focusAttempts = 0;
      envFocusBoom.elements.heading.focus = () => {
        focusAttempts += 1;
        throw new Error('detached-heading-focus-boom');
      };
      let pushState: (s: unknown) => void = () => undefined;
      envFocusBoom.win.ludyDesktopBridge = {
        homeInit: async () => null,
        onHomeState: (cb: (s: unknown) => void) => {
          pushState = cb;
          return () => undefined;
        },
      };
      g.window = envFocusBoom.win;
      g.document = envFocusBoom.doc;
      expect(() => bootHomeUi()).not.toThrow();

      const hostilePushedState: Record<string, unknown> = {
        icon: 'signed-in',
        statusLines: ['Đã đăng nhập (org-a)'],
      };
      Object.defineProperty(hostilePushedState, 'upcomingEvents', {
        enumerable: true,
        get() {
          throw new Error('pushed-upcoming-boom');
        },
      });
      expect(() => pushState(hostilePushedState)).not.toThrow();
      expect(focusAttempts).toBe(1);
      expect(envFocusBoom.elements.statusList.children.map((li) => li.textContent)).toEqual([
        'Đã đăng nhập (org-a)',
      ]);

      // Subsequent push does not re-attempt heading focus.
      expect(() => pushState(makeBaseState({ statusLines: ['Đã đăng nhập (org-a), cập nhật'] }))).not.toThrow();
      expect(focusAttempts).toBe(1);
      envFocusBoom.win.dispatch('pagehide');
    } finally {
      if (hasPrevWindow) g.window = prevWindow;
      else delete g.window;
      if (hasPrevDocument) g.document = prevDocument;
      else delete g.document;
    }
  });

  it('guards non-string event.key, throwing target getters, and throwing shortcut callbacks in bindHomeKeyboardShortcuts', () => {
    let listener: ((ev: HomeKeyboardShortcutEvent) => void) | null = null;
    let throwFilterVisible = false;
    let throwRefresh = false;
    let throwSelect = false;
    let refreshCount = 0;
    const selected: string[] = [];

    const dispose = bindHomeKeyboardShortcuts({
      addKeydownListener: (cb) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
      isFilterBarVisible: () => {
        if (throwFilterVisible) throw new Error('visible-boom');
        return true;
      },
      onRefresh: () => {
        refreshCount += 1;
        if (throwRefresh) throw new Error('refresh-boom');
      },
      onSelectFilter: (filter) => {
        selected.push(filter);
        if (throwSelect) throw new Error('select-boom');
      },
    });

    // Non-string event.key, null event, and throwing event getters never throw.
    for (const synthetic of [
      null,
      undefined,
      { key: undefined, ctrlKey: true, preventDefault: () => undefined },
      { key: null, metaKey: true, preventDefault: () => undefined },
      { key: 123, ctrlKey: true, preventDefault: () => undefined },
      { key: {}, ctrlKey: true, preventDefault: () => undefined },
    ]) {
      expect(() => listener?.(synthetic as unknown as HomeKeyboardShortcutEvent)).not.toThrow();
    }

    // Throwing getters on event.target (isContentEditable, getAttribute, tagName) are caught safely.
    const hostileTarget: Record<string, unknown> = {};
    Object.defineProperty(hostileTarget, 'isContentEditable', {
      get() {
        throw new Error('isContentEditable-boom');
      },
    });
    Object.defineProperty(hostileTarget, 'tagName', {
      get() {
        throw new Error('tagName-boom');
      },
    });
    hostileTarget.getAttribute = () => {
      throw new Error('getAttribute-boom');
    };
    expect(() =>
      listener?.({
        key: 'F5',
        target: hostileTarget as unknown as EventTarget,
        preventDefault: () => undefined,
      }),
    ).not.toThrow();
    expect(refreshCount).toBe(1);

    // Case-insensitive contenteditable="TRUE" still suppresses shortcuts.
    expect(() =>
      listener?.({
        key: 'F5',
        target: { getAttribute: () => 'TRUE' } as unknown as EventTarget,
        preventDefault: () => undefined,
      }),
    ).not.toThrow();
    expect(refreshCount).toBe(1);

    // Throwing callbacks (isFilterBarVisible, onRefresh, onSelectFilter) are caught without breaking future events.
    throwFilterVisible = true;
    expect(() => listener?.({ key: '2', preventDefault: () => undefined })).not.toThrow();
    expect(selected).toEqual([]);
    throwFilterVisible = false;

    throwRefresh = true;
    expect(() => listener?.({ key: 'r', ctrlKey: true, preventDefault: () => undefined })).not.toThrow();
    expect(refreshCount).toBe(2);
    throwRefresh = false;

    throwSelect = true;
    expect(() => listener?.({ key: '3', preventDefault: () => undefined })).not.toThrow();
    expect(selected).toEqual(['processing']);
    throwSelect = false;

    // Listener still works normally after caught callback errors.
    expect(() => listener?.({ key: '4', preventDefault: () => undefined })).not.toThrow();
    expect(selected).toEqual(['processing', 'error']);

    dispose();
  });

  it('does not mask a successful execCommand copy fallback when prevActive.focus() throws', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevNavigator = Object.getOwnPropertyDescriptor(g, 'navigator');
    const prevDocument = g.document;
    try {
      let removed = false;
      let focusThrown = false;
      const fakeBody = {
        children: [] as unknown[],
        appendChild(node: unknown) {
          this.children.push(node);
          return node;
        },
      };
      Object.defineProperty(g, 'navigator', {
        configurable: true,
        value: {
          clipboard: {
            writeText: async () => {
              throw new Error('NotAllowedError');
            },
          },
        },
      });
      g.document = {
        activeElement: {
          focus() {
            focusThrown = true;
            throw new Error('cross-realm-focus-boom');
          },
        },
        body: fakeBody,
        createElement: () => ({
          value: '',
          className: '',
          readOnly: false,
          tabIndex: 0,
          setAttribute: () => undefined,
          focus: () => undefined,
          select: () => undefined,
          remove() {
            removed = true;
          },
        }),
        execCommand: (cmd: string) => cmd === 'copy',
      };

      await expect(defaultCopyPrepText('Chuẩn bị họp: OK')).resolves.toBeUndefined();
      expect(removed).toBe(true);
      expect(focusThrown).toBe(true);
    } finally {
      if (prevNavigator) Object.defineProperty(g, 'navigator', prevNavigator);
      else delete g.navigator;
      g.document = prevDocument;
    }
  });
});

describe('home-ui.ts disclosure focus rescue, prep a11y, clipboard guard, org-switch reset, locale fallback, ticker isolation, and double-boot guard (#11237)', () => {
  type DocArg = Pick<Document, 'createElement' | 'activeElement'>;

  const makePrep = (agendaId: string): HomeAgendaPrep =>
    ({
      agendaId,
      previousMeetingId: `m-${agendaId}`,
      previousMeetingTitle: 'Họp tuần',
      previousMeetingDate: '2026-12-15',
      openActions: [{ title: 'Gửi báo giá', dueDate: '2026-12-30' }],
      decisions: ['Chốt giá'],
    }) as unknown as HomeAgendaPrep;

  const makeEvent = (i: number, prep?: HomeAgendaPrep): HomeUpcomingEvent =>
    ({
      id: `ev-${i}`,
      title: `Sự kiện ${i}`,
      joinHost: null,
      startsAt: '2026-12-22T09:00:00+07:00',
      endsAt: '2026-12-22T10:00:00+07:00',
      ...(prep ? { prep } : {}),
    }) as unknown as HomeUpcomingEvent;

  const applierFor = (
    env: ReturnType<typeof createFakeDom>,
    callbacks: Parameters<typeof createHomeApplier>[1] = () => undefined,
  ) => {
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
  };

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

  it('prep card collapse: aria-controls, aria-hidden + inert, focus rescue, bounded collapsedAgendaIds, and hidden empty card on invalid prep', () => {
    const env = createFakeDom();
    const collapsed = new Set<string>();
    for (let i = 0; i < MAX_COLLAPSED_AGENDA_IDS + 20; i += 1) collapsed.add(`old-${i}`);
    const card = buildPrepCard(
      makePrep('a 1/x'),
      collapsed,
      undefined,
      env.doc as unknown as DocArg,
      Date.now(),
    ) as unknown as FakeElement;
    const nodes = walk(card);
    const toggle = nodes.find((n) => n.className === 'home-prep-toggle')!;
    const body = nodes.find((n) => n.className === 'home-prep-body')!;
    const copyBtn = nodes.find((n) => n.className.includes('home-prep-copy'))!;
    expect(body.id).toMatch(/^home-prep-body-a-1-x-[0-9a-z]+$/);
    const otherCard = buildPrepCard(
      makePrep('a-1-x'),
      new Set(),
      undefined,
      env.doc as unknown as DocArg,
      Date.now(),
    ) as unknown as FakeElement;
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

    // Null/non-object prep never throws and yields a hidden empty card.
    for (const bad of [null, 'x', 42, []]) {
      const badCard = buildPrepCard(
        bad as unknown as HomeAgendaPrep,
        new Set(),
        undefined,
        env.doc as unknown as DocArg,
        Date.now(),
      ) as unknown as FakeElement;
      expect(badCard.hidden).toBe(true);
      expect(badCard.children).toHaveLength(0);
    }
  });

  it('detached copy button refuses to write stale prep text to the clipboard', async () => {
    const env = createFakeDom();
    const writes: string[] = [];
    const card = buildPrepCard(
      makePrep('a1'),
      new Set(),
      undefined,
      env.doc as unknown as DocArg,
      Date.now(),
      async (text) => {
        writes.push(text);
      },
    ) as unknown as FakeElement;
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

  it('org switch and disconnect reset all render keys and notify onSessionReset once per transition', () => {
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
    const firstPrimaryBtn = env.elements.primaryBox.children[0];
    apply(makeBaseState({ statusLines: ['Đã đăng nhập (org-b)'], upcomingEvents: [makeEvent(1)] }));
    expect(resets).toBe(1);
    // Same payload is fully re-rendered after the switch, so no prior-org DOM node survives.
    expect(env.elements.upcomingList.children[0]).not.toBe(firstRow);
    expect(env.elements.primaryBox.children[0]).not.toBe(firstPrimaryBtn);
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
              {
                ...makeEvent(1),
                startsAt: '2026-12-22T02:05:00Z',
                endsAt: '2026-12-22T03:30:00Z',
              } as HomeUpcomingEvent,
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
    const upcomingText = walk(env.elements.upcomingList)
      .map((n) => n.textContent)
      .join('|');
    expect(upcomingText).toContain('09:05 - 10:30');
    const recentText = walk(env.elements.recentList)
      .map((n) => n.textContent)
      .join('|');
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

  it('repeated bootHomeUi disposes prior listeners and token-guards in-flight IPC across org switch', async () => {
    const g = globalThis as Record<string, unknown>;
    const hadWindow = Object.hasOwn(g, 'window');
    const hadDocument = Object.hasOwn(g, 'document');
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      const env = createFakeDom();
      let subscriptions = 0;
      let unsubscribes = 0;
      const pushers: Array<(s: HomeViewState) => void> = [];
      const actionResolvers: Array<() => void> = [];
      let actionCalls = 0;
      env.win.ludyDesktopBridge = {
        homeInit: async () => [makeBaseState()],
        homeAction: () => {
          actionCalls += 1;
          return new Promise<boolean>((resolve) => {
            actionResolvers.push(() => resolve(true));
          });
        },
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

      // Token-guarded inFlightIpc: stale org-a settle cannot clear org-b's active lock.
      pushers[1]!(makeBaseState({ statusLines: ['Đã đăng nhập (org-a)'] }));
      const orgABtn = env.elements.primaryBox.children[0]!;
      orgABtn.listeners.click?.[0]?.();
      expect(actionCalls).toBe(1);

      // Switch to org-b: session reset clears inFlightIpc so org-b can fire immediately.
      pushers[1]!(makeBaseState({ statusLines: ['Đã đăng nhập (org-b)'] }));
      const orgBBtn = env.elements.primaryBox.children[0]!;
      orgBBtn.listeners.click?.[0]?.();
      expect(actionCalls).toBe(2);

      // Stale org-a promise settles: must NOT unlock org-b's in-flight call.
      actionResolvers[0]!();
      await flush();
      orgBBtn.listeners.click?.[0]?.();
      expect(actionCalls).toBe(2);

      // Org-b promise settles: unlocks cleanly.
      actionResolvers[1]!();
      await flush();
      orgBBtn.listeners.click?.[0]?.();
      expect(actionCalls).toBe(3);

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
