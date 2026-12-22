// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit and DOM tests for Desktop Home UI controller (apps/desktop/src/capture/ui/home-ui.ts, #10743).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { HomeAgendaPrep, HomeRecentFilterId, HomeViewState } from '../src/capture/ui/home-model.ts';
import {
  bootHomeUi,
  buildPrepCard,
  cleanInlineTextLocal,
  createHomeApplier,
  formatDurationVi,
  formatShortDate,
  parseStrictIsoMsLocal,
  visibleHomeStatusLines,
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

describe('home-ui.ts hardening (#10743)', () => {
  it('stays self-contained with zero runtime imports and zero em dashes', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/capture/ui/home-ui.ts', import.meta.url)), 'utf8');
    expect(stripTypeScriptTypes(src, { mode: 'strip' })).not.toMatch(/^\s*import\b/m);
    expect(src).not.toContain('\u2014');
  });

  it('enforces strict ISO/Gregorian calendar parsing and rejects rollover or impossible timestamps', () => {
    expect(parseStrictIsoMsLocal('2026-12-18T09:00:00Z')).toBe(Date.UTC(2026, 11, 18, 9, 0, 0));
    expect(parseStrictIsoMsLocal('2024-02-29T09:30:15.250Z')).toBe(Date.UTC(2024, 1, 29, 9, 30, 15, 250));
    expect(parseStrictIsoMsLocal('2000-02-29T00:00:00Z')).toBe(Date.UTC(2000, 1, 29, 0, 0, 0));
    expect(parseStrictIsoMsLocal('2026-12-18T16:00:00+07:00')).toBe(Date.UTC(2026, 11, 18, 9, 0, 0));
    expect(parseStrictIsoMsLocal('2026-12-18T09:00:00.123456789Z')).toBe(Date.UTC(2026, 11, 18, 9, 0, 0, 123));

    // Impossible Gregorian calendar dates and out-of-range time/tz fields are rejected.
    expect(parseStrictIsoMsLocal('2026-02-31T09:00:00Z')).toBeNull();
    expect(parseStrictIsoMsLocal('2026-02-29T09:00:00Z')).toBeNull();
    expect(parseStrictIsoMsLocal('1900-02-29T09:00:00Z')).toBeNull();
    expect(parseStrictIsoMsLocal('2026-04-31T09:00:00Z')).toBeNull();
    expect(parseStrictIsoMsLocal('2026-13-01T09:00:00Z')).toBeNull();
    expect(parseStrictIsoMsLocal('0000-01-01T00:00:00Z')).toBeNull();
    expect(parseStrictIsoMsLocal('0099-12-31T23:59:59Z')).toBeNull();
    expect(parseStrictIsoMsLocal('0100-01-01T00:00:00Z')).toBe(Date.UTC(100, 0, 1, 0, 0, 0));
    expect(parseStrictIsoMsLocal('2026-12-18T24:00:00Z')).toBeNull();
    expect(parseStrictIsoMsLocal('2026-12-18T09:60:00Z')).toBeNull();
    expect(parseStrictIsoMsLocal('2026-12-18T09:00:60Z')).toBeNull();
    expect(parseStrictIsoMsLocal('2026-12-18T09:00:00+24:00')).toBeNull();
    expect(parseStrictIsoMsLocal('2026-12-18T09:00:00+07:60')).toBeNull();
    expect(parseStrictIsoMsLocal('2026-12-18')).toBeNull();
    expect(parseStrictIsoMsLocal('Feb 31 2026 09:00:00 GMT')).toBeNull();
    expect(parseStrictIsoMsLocal('')).toBeNull();

    // Impossible ISO timestamp with valid calendar prefix returns empty in formatShortDate.
    expect(formatShortDate('2026-12-18T25:00:00Z')).toBe('');
    expect(formatShortDate('2026-12-18 25:00:00Z')).toBe('');
    expect(formatShortDate('2026-02-31T09:00:00Z')).toBe('');
  });

  it('normalizes to NFC and strips surrogates, controls, bidi, separators, Unicode tags, invisible format chars, and edge ZWJ', () => {
    const nfd = 'Họp tuần sản phẩm'.normalize('NFD');
    expect(cleanInlineTextLocal(nfd, 160)).toBe('Họp tuần sản phẩm');

    // Lone surrogates and surrogate smuggling across stripped controls must never merge.
    const smuggled = '\uD83D\u202E\uDE80Xin\u0000\u0007\u0085\u2028chào\u2029\u2066thế\u2069giới\uDC00\uD800';
    const cleanedSmuggled = cleanInlineTextLocal(smuggled, 160);
    expect(cleanedSmuggled).toBe('Xin chào thếgiới');
    expect(cleanedSmuggled.isWellFormed()).toBe(true);
    expect(cleanedSmuggled).not.toContain('🚀');

    // Invisible format chars, Unicode tags, and edge ZWJ are stripped while internal emoji ZWJ stays intact.
    const invisible =
      '\uFEFF\u200D\u00AD\u200B\u200C\u2060\u{E0001}\u{E0061}\u{E007F}Họp \u200Dnhóm\u200D 👩‍💻\u200D\u200B';
    expect(cleanInlineTextLocal(invisible, 160)).toBe('Họp nhóm 👩‍💻');

    // Standalone or whitespace-only ZWJ becomes empty; non-emoji ZWJ is stripped and emoji ZWJ is never split mid-cluster (#11690).
    expect(cleanInlineTextLocal('\u200D', 10)).toBe('');
    expect(cleanInlineTextLocal(' \u200D \u200B ', 10)).toBe('');
    expect(cleanInlineTextLocal('ABCD\u200DEFGH', 5)).toBe('ABCDE');
    expect(cleanInlineTextLocal('Hi 👨‍👩‍👧‍👦', 5)).toBe('Hi');

    // Long non-emoji ZWJ run completes linearly without ReDoS and strips non-emoji ZWJ cleanly (#11690).
    expect(cleanInlineTextLocal(`a${'\u200D'.repeat(10_000)}b`, 10)).toBe('ab');

    // Non-positive or non-finite limits return empty.
    expect(cleanInlineTextLocal('Hello', 0)).toBe('');
    expect(cleanInlineTextLocal('Hello', -5)).toBe('');
    expect(cleanInlineTextLocal('Hello', Number.NaN)).toBe('');
    expect(cleanInlineTextLocal('Hello', Number.POSITIVE_INFINITY)).toBe('');
  });

  it('formats durations across 59.5s-60s and 59.5m-60m boundaries without 60 giây or 60 phút', () => {
    expect(formatDurationVi(0)).toBe('');
    expect(formatDurationVi(-10)).toBe('');
    expect(formatDurationVi(0.4)).toBe('');
    expect(formatDurationVi(0.5)).toBe('1 giây');
    expect(formatDurationVi(59.4)).toBe('59 giây');
    expect(formatDurationVi(59.5)).toBe('1 phút');
    expect(formatDurationVi(59.6)).toBe('1 phút');
    expect(formatDurationVi(59.99)).toBe('1 phút');
    expect(formatDurationVi(60)).toBe('1 phút');
    expect(formatDurationVi(90)).toBe('2 phút');
    expect(formatDurationVi(3569)).toBe('59 phút');
    expect(formatDurationVi(3570)).toBe('1 giờ');
    expect(formatDurationVi(3600)).toBe('1 giờ');
    expect(formatDurationVi(3660)).toBe('1 giờ 1 phút');
    expect(formatDurationVi(Number.NaN)).toBe('');
    expect(formatDurationVi(Number.POSITIVE_INFINITY)).toBe('');
    expect(formatDurationVi(Number.NEGATIVE_INFINITY)).toBe('');
  });

  it('normalizes NFD Vietnamese status lines for updater filtering, account-switch resets, and disconnected detection', () => {
    const updaterOffNfd = 'Tự cập nhật: tắt (chưa có địa chỉ cập nhật)'.normalize('NFD');
    const signedInOrgANfd = 'Đã đăng nhập (org-a)'.normalize('NFD');
    const signedInOrgBNfd = 'Đã đăng nhập (org-b)'.normalize('NFD');
    const signedOutNfd = 'Chưa đăng nhập'.normalize('NFD');
    const waitingBrowserNfd = 'Đang chờ bạn đăng nhập trên trình duyệt'.normalize('NFD');

    expect(visibleHomeStatusLines([signedInOrgANfd, updaterOffNfd])).toEqual(['Đã đăng nhập (org-a)']);
    expect(visibleHomeStatusLines([`\u202E${updaterOffNfd}\u200B`])).toEqual([
      'Tự cập nhật: tắt (chưa có địa chỉ cập nhật)',
    ]);
    expect(visibleHomeStatusLines(['\u200B\u202E', signedOutNfd])).toEqual(['Chưa đăng nhập']);

    const { doc, elements } = createFakeDom();
    const agendaId = '11111111-1111-4111-8111-111111111111';
    const prevMeetingId = '22222222-2222-4222-8222-222222222222';
    const recentId = '33333333-3333-4333-8333-333333333333';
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
      },
      () => undefined,
      doc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      () => nowMs,
    );

    const makeOrgState = (statusLines: string[]) =>
      makeBaseState({
        statusLines,
        upcomingEvents: [
          {
            id: agendaId,
            title: 'Họp giao ban',
            startsAt: '2026-12-18T09:10:00Z',
            endsAt: '2026-12-18T09:40:00Z',
            joinHost: 'meet.google.com',
            prep: {
              agendaId,
              previousMeetingId: prevMeetingId,
              previousMeetingTitle: 'Họp tuần trước',
              previousMeetingDate: '2026-12-11T09:00:00Z',
              decisions: ['Chốt ngân sách'],
              openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-12-17' }],
            },
          },
        ],
        recentMeetings: [
          {
            meetingId: recentId,
            title: 'Biên bản sẵn sàng',
            recordedAtMs: Date.UTC(2026, 11, 18, 8, 0, 0),
            lengthSeconds: 120,
            status: 'completed',
          },
        ],
      });

    apply(makeOrgState([signedInOrgANfd, updaterOffNfd]));
    expect(apply.isSignedIn()).toBe(true);
    expect(elements.statusList.children.map((li) => li.textContent)).toEqual(['Đã đăng nhập (org-a)']);

    // Collapse prep card and select 'ready' filter.
    const toggleBtn = walk(elements.upcomingList).find((n) => n.dataset.prepToggleId === agendaId)!;
    toggleBtn.listeners.click?.[0]?.();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(apply.selectRecentFilter('ready')).toBe(true);
    const readyPillBefore = walk(elements.recentFilters).find((n) => n.dataset.recentFilter === 'ready')!;
    expect(readyPillBefore.getAttribute('aria-pressed')).toBe('true');

    // Same org in NFC must NOT spuriously reset filter or collapsed prep state.
    apply(makeOrgState(['Đã đăng nhập (org-a)']));
    const readyPillSameOrg = walk(elements.recentFilters).find((n) => n.dataset.recentFilter === 'ready')!;
    expect(readyPillSameOrg.getAttribute('aria-pressed')).toBe('true');
    const toggleSameOrg = walk(elements.upcomingList).find((n) => n.dataset.prepToggleId === agendaId)!;
    expect(toggleSameOrg.getAttribute('aria-expanded')).toBe('false');

    // Switching to org-b in NFD MUST reset activeRecentFilter to 'all' and clear collapsed prep state.
    apply(makeOrgState([signedInOrgBNfd]));
    const allPillAfterSwitch = walk(elements.recentFilters).find((n) => n.dataset.recentFilter === 'all')!;
    expect(allPillAfterSwitch.getAttribute('aria-pressed')).toBe('true');
    const toggleAfterSwitch = walk(elements.upcomingList).find((n) => n.dataset.prepToggleId === agendaId)!;
    expect(toggleAfterSwitch.getAttribute('aria-expanded')).toBe('true');

    // Disconnected NFD status lines mark Home state as disconnected even without icon === 'signed-out'.
    expect(apply.selectRecentFilter('ready')).toBe(true);
    apply(makeOrgState([`\u202E${signedOutNfd}\u200B`]));
    expect(apply.isSignedIn()).toBe(false);
    expect(apply.hasRecentMeetings()).toBe(false);
    const allPillAfterDisconnect = walk(elements.recentFilters).find((n) => n.dataset.recentFilter === 'all')!;
    expect(allPillAfterDisconnect.getAttribute('aria-pressed')).toBe('true');

    apply(makeOrgState([waitingBrowserNfd]));
    expect(apply.isSignedIn()).toBe(false);
  });

  it('sanitizes DOM textContent and aria-label fields, guards non-finite recordedAtMs/tickNowMs, and rejects invalid/prototype filter keys', async () => {
    const { doc, elements } = createFakeDom();
    let clockMs = Date.UTC(2026, 11, 18, 9, 0, 0);
    const agendaId = '11111111-1111-4111-8111-111111111111';
    const prevMeetingId = '22222222-2222-4222-8222-222222222222';
    const recentId = '33333333-3333-4333-8333-333333333333';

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
      },
      () => undefined,
      doc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      () => clockMs,
    );

    const dirtyPrep: HomeAgendaPrep = {
      agendaId,
      previousMeetingId: prevMeetingId,
      previousMeetingTitle: '\u202E\u0000Họp\u200B tuần\u2028trước\u{E0061}\u200D'.normalize('NFD'),
      previousMeetingDate: '2026-02-31T09:00:00Z',
      decisions: ['\u2066Chốt\u00AD giá\u2069\uD800', '\u200B\u202E'],
      openActions: [{ title: '\uFEFFGửi\u200C hợp\u2029đồng\uDC00', dueDate: '2026-12-17' }],
    };

    apply(
      makeBaseState({
        statusLines: ['\u202EĐã đăng nhập (dos)\u200B\u{E0001}'],
        upcomingEvents: [
          {
            id: agendaId,
            title: '\u202EHọp\u0000\u200B giao\u2028ban\uD83D\u202E\uDE80\u200D',
            startsAt: '2026-02-31T09:00:00Z',
            endsAt: '2026-02-31T09:30:00Z',
            joinHost: '\u2066meet.google.com\u2069\u200B\u00AD',
            prep: dirtyPrep,
          },
        ],
        recentMeetings: [
          {
            meetingId: recentId,
            title: '\uFEFFBiên\u202E bản\u2029tuần\u{E007F}\u200D',
            recordedAtMs: Number.POSITIVE_INFINITY,
            lengthSeconds: 59.6,
            status: 'completed',
          },
        ],
      }),
    );

    // Status lines sanitized in DOM.
    expect(elements.statusList.children.map((li) => li.textContent)).toEqual(['Đã đăng nhập (dos)']);

    // Upcoming event title, aria-label, joinHost, and impossible dates sanitized.
    const upcomingNodes = walk(elements.upcomingList);
    const upcomingTitle = upcomingNodes.find((n) => n.className === 'home-upcoming-title')!;
    const upcomingDetail = upcomingNodes.find((n) => n.className.includes('home-upcoming-detail'))!;
    const recordBtn = upcomingNodes.find((n) => n.dataset.eventId === agendaId)!;
    expect(upcomingTitle.textContent).toBe('Họp giao ban');
    expect(upcomingTitle.textContent.isWellFormed()).toBe(true);
    expect(recordBtn.getAttribute('aria-label')).toBe('Ghi cuộc họp Họp giao ban');
    // Impossible ISO timestamps produce no clock rollover; sanitized joinHost remains.
    expect(upcomingDetail.textContent).toBe('meet.google.com');

    // Prep card title, aria-labels, action/decision text sanitized.
    const prevMeta = upcomingNodes.find((n) => n.className === 'home-prep-meta')!;
    const prepCopyBtn = upcomingNodes.find((n) => n.dataset.prepCopyId === agendaId)!;
    const prepOpenBtn = upcomingNodes.find((n) => n.dataset.prepMeetingId === prevMeetingId)!;
    const prepTexts = upcomingNodes.filter((n) => n.className === 'home-prep-text').map((n) => n.textContent);
    expect(prevMeta.textContent).toBe('Họp tuần trước');
    expect(prepCopyBtn.getAttribute('aria-label')).toBe('Sao chép chuẩn bị: Họp tuần trước');
    expect(prepOpenBtn.getAttribute('aria-label')).toBe('Mở trên Ludy: Họp tuần trước');
    expect(prepTexts).toEqual(['Gửi hợp đồng', 'Chốt giá']);

    // Recent meeting title, aria-label, Infinity recordedAtMs, and 59.6s -> "1 phút".
    const recentNodes = walk(elements.recentList);
    const recentTitle = recentNodes.find((n) => n.className === 'home-upcoming-title')!;
    const recentDetail = recentNodes.find((n) => n.className.includes('home-recent-detail'))!;
    const recentBtn = recentNodes.find((n) => n.dataset.meetingId === recentId)!;
    expect(recentTitle.textContent).toBe('Biên bản tuần');
    expect(recentBtn.getAttribute('aria-label')).toBe('Mở biên bản Biên bản tuần trên web');
    expect(recentDetail.textContent).toBe('1 phút');

    // Prototype / invalid filter keys are rejected safely without changing DOM or filter state.
    const initialRecentItem = elements.recentList.children[0];
    for (const badFilter of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'unknown', '']) {
      expect(apply.selectRecentFilter(badFilter as HomeRecentFilterId)).toBe(false);
    }
    expect(elements.recentList.children[0]).toBe(initialRecentItem);
    const allPill = walk(elements.recentFilters).find((n) => n.dataset.recentFilter === 'all')!;
    expect(allPill.getAttribute('aria-pressed')).toBe('true');

    // Non-finite tickNowMs and impossible event ISO dates never trigger bogus countdowns or spurious DOM rebuilds.
    const initialUpcomingLi = elements.upcomingList.children[0];
    expect(apply.tickCountdowns(Number.NaN)).toBe(false);
    expect(apply.tickCountdowns(Number.POSITIVE_INFINITY)).toBe(false);
    expect(apply.tickCountdowns(Number.NEGATIVE_INFINITY)).toBe(false);
    expect(apply.tickCountdowns(Date.UTC(2026, 11, 18, 9, 5, 0))).toBe(false);
    expect(elements.upcomingList.children[0]).toBe(initialUpcomingLi);

    // Non-finite injectable now() clock also returns false cleanly.
    clockMs = Number.NaN;
    expect(apply.tickCountdowns()).toBe(false);
    expect(elements.upcomingList.children[0]).toBe(initialUpcomingLi);

    // On the exact rolled-over date (2026-03-03 08:57Z, 3m before JS rollover of 2026-02-31T09:00Z),
    // tickCountdowns must NOT mark the event imminent or rebuild DOM on the same Vietnam calendar day.
    const rolloverDom = createFakeDom();
    const rolloverApply = createHomeApplier(
      {
        dot: rolloverDom.elements.dot,
        statusSection: rolloverDom.elements.statusSection,
        statusList: rolloverDom.elements.statusList as unknown as HTMLElement,
        primaryBox: rolloverDom.elements.primaryBox as unknown as HTMLElement,
        secondaryBox: rolloverDom.elements.secondaryBox as unknown as HTMLElement,
        upcomingSection: rolloverDom.elements.upcomingSection as unknown as HTMLElement,
        upcomingList: rolloverDom.elements.upcomingList as unknown as HTMLElement,
        upcomingEmpty: rolloverDom.elements.upcomingEmpty as unknown as HTMLElement,
      },
      () => undefined,
      rolloverDom.doc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      () => Date.UTC(2026, 2, 3, 8, 0, 0),
    );
    rolloverApply(
      makeBaseState({
        upcomingEvents: [
          {
            id: agendaId,
            title: 'Họp ngày bất khả thi',
            startsAt: '2026-02-31T09:00:00Z',
            endsAt: '2026-02-31T09:30:00Z',
            joinHost: 'meet.google.com',
          },
        ],
      }),
    );
    const rolloverLi = rolloverDom.elements.upcomingList.children[0];
    expect(rolloverApply.tickCountdowns(Date.UTC(2026, 2, 3, 8, 57, 0))).toBe(false);
    expect(rolloverDom.elements.upcomingList.children[0]).toBe(rolloverLi);
    expect(
      walk(rolloverDom.elements.upcomingList).filter(
        (n) => n.className.includes('home-countdown-badge') || n.className.includes('home-imminent-badge'),
      ),
    ).toHaveLength(0);

    // Direct buildPrepCard with empty-after-sanitization title and malformed lists falls back cleanly without wedging Copy.
    let copiedMalformed = '';
    const fallbackCard = buildPrepCard(
      {
        ...dirtyPrep,
        previousMeetingTitle: '\u202E\u200B\u0000\u200D',
        openActions: null as unknown as HomeAgendaPrep['openActions'],
        decisions: null as unknown as HomeAgendaPrep['decisions'],
      },
      new Set<string>(),
      undefined,
      doc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      Date.UTC(2026, 11, 18, 9, 0, 0),
      async (text) => {
        copiedMalformed = text;
      },
    ) as unknown as FakeElement;
    const fallbackCopyBtn = walk(fallbackCard).find((n) => n.dataset.prepCopyId === agendaId)!;
    expect(fallbackCopyBtn.getAttribute('aria-label')).toBe('Sao chép chuẩn bị: Cuộc họp');
    expect(() => fallbackCopyBtn.listeners.click?.[0]?.()).not.toThrow();
    await flush();
    expect(copiedMalformed).toBe('Chuẩn bị họp: Cuộc họp');
    expect(fallbackCopyBtn.disabled).toBe(false);
    expect(fallbackCopyBtn.getAttribute('aria-busy')).toBeNull();
  });

  it('fails safely in bootHomeUi when bridge hooks are missing or throw and runs initial heading focus once', async () => {
    const g = globalThis as Record<string, unknown>;
    const hasPrevWindow = Object.hasOwn(g, 'window');
    const hasPrevDocument = Object.hasOwn(g, 'document');
    const prevWindow = g.window;
    const prevDocument = g.document;

    try {
      // 1. Missing bridge.onHomeState -> no throw, 0 listeners attached, homeInit not called.
      const envMissingSub = createFakeDom();
      let initCalledMissingSub = 0;
      envMissingSub.win.ludyDesktopBridge = {
        homeInit: async () => {
          initCalledMissingSub += 1;
          return makeBaseState();
        },
      };
      g.window = envMissingSub.win;
      g.document = envMissingSub.doc;
      expect(() => bootHomeUi()).not.toThrow();
      expect(initCalledMissingSub).toBe(0);
      expect(envMissingSub.elements.upcomingToggle.listeners.click ?? []).toHaveLength(0);
      expect(envMissingSub.docListeners.visibilitychange ?? []).toHaveLength(0);
      expect(envMissingSub.winListeners.keydown ?? []).toHaveLength(0);

      // 2. Missing bridge.homeInit -> no throw, 0 listeners attached, onHomeState not called.
      const envMissingInit = createFakeDom();
      let subCalledMissingInit = 0;
      envMissingInit.win.ludyDesktopBridge = {
        onHomeState: () => {
          subCalledMissingInit += 1;
          return () => undefined;
        },
      };
      g.window = envMissingInit.win;
      g.document = envMissingInit.doc;
      expect(() => bootHomeUi()).not.toThrow();
      expect(subCalledMissingInit).toBe(0);
      expect(envMissingInit.elements.upcomingRefresh.listeners.click ?? []).toHaveLength(0);
      expect(envMissingInit.docListeners.visibilitychange ?? []).toHaveLength(0);
      expect(envMissingInit.winListeners.keydown ?? []).toHaveLength(0);

      // 3. Throwing bridge.onHomeState -> no uncaught throw, full listener rollback, homeInit not called.
      const envThrowSub = createFakeDom();
      let initCalledThrowSub = 0;
      envThrowSub.win.ludyDesktopBridge = {
        homeInit: async () => {
          initCalledThrowSub += 1;
          return makeBaseState();
        },
        onHomeState: () => {
          throw new Error('onHomeState boom');
        },
      };
      g.window = envThrowSub.win;
      g.document = envThrowSub.doc;
      expect(() => bootHomeUi()).not.toThrow();
      expect(initCalledThrowSub).toBe(0);
      expect(envThrowSub.elements.upcomingToggle.listeners.click ?? []).toHaveLength(0);
      expect(envThrowSub.elements.recentToggle.listeners.click ?? []).toHaveLength(0);
      expect(envThrowSub.elements.permsToggle.listeners.click ?? []).toHaveLength(0);
      expect(envThrowSub.elements.upcomingRefresh.listeners.click ?? []).toHaveLength(0);
      expect(envThrowSub.elements.recentRefresh.listeners.click ?? []).toHaveLength(0);
      expect(envThrowSub.elements.permsRefresh.listeners.click ?? []).toHaveLength(0);
      expect(envThrowSub.docListeners.visibilitychange ?? []).toHaveLength(0);
      expect(envThrowSub.winListeners.keydown ?? []).toHaveLength(0);
      expect(envThrowSub.winListeners.beforeunload ?? []).toHaveLength(0);
      expect(envThrowSub.winListeners.pagehide ?? []).toHaveLength(0);

      // 4. Synchronously throwing bridge.homeInit -> no uncaught throw, full listener + subscription rollback.
      const envThrowInit = createFakeDom();
      let unsubscribed = 0;
      envThrowInit.win.ludyDesktopBridge = {
        homeInit: () => {
          throw new Error('homeInit sync boom');
        },
        onHomeState: () => () => {
          unsubscribed += 1;
        },
      };
      g.window = envThrowInit.win;
      g.document = envThrowInit.doc;
      expect(() => bootHomeUi()).not.toThrow();
      expect(unsubscribed).toBe(1);
      expect(envThrowInit.elements.upcomingToggle.listeners.click ?? []).toHaveLength(0);
      expect(envThrowInit.elements.upcomingRefresh.listeners.click ?? []).toHaveLength(0);
      expect(envThrowInit.docListeners.visibilitychange ?? []).toHaveLength(0);
      expect(envThrowInit.winListeners.keydown ?? []).toHaveLength(0);
      expect(envThrowInit.winListeners.beforeunload ?? []).toHaveLength(0);
      expect(envThrowInit.winListeners.pagehide ?? []).toHaveLength(0);

      // 5. Initial heading focus runs ONCE when first state arrives via onHomeState (late homeInit & further pushes do not re-focus).
      const envPushFirst = createFakeDom();
      let resolveInit1: (s: HomeViewState | null) => void = () => undefined;
      let pushState1: (s: HomeViewState) => void = () => undefined;
      envPushFirst.win.ludyDesktopBridge = {
        homeInit: () =>
          new Promise<HomeViewState | null>((resolve) => {
            resolveInit1 = resolve;
          }),
        homeAction: async () => true,
        homeRefreshAgenda: async () => [],
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRefreshPermissions: async () => null,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        onHomeState: (cb: (s: HomeViewState) => void) => {
          pushState1 = cb;
          return () => undefined;
        },
      };
      g.window = envPushFirst.win;
      g.document = envPushFirst.doc;
      bootHomeUi();

      // Malformed null push is ignored and does not focus.
      pushState1(null as unknown as HomeViewState);
      expect(envPushFirst.elements.heading.focusedCount).toBe(0);

      pushState1(makeBaseState({ statusLines: ['Đã đăng nhập (org-a)'] }));
      expect(envPushFirst.elements.heading.focusedCount).toBe(1);

      pushState1(makeBaseState({ statusLines: ['Đã đăng nhập (org-a), đang ghi 00:01'] }));
      resolveInit1(makeBaseState({ statusLines: ['Đã đăng nhập (stale)'] }));
      await flush();
      expect(envPushFirst.elements.heading.focusedCount).toBe(1);
      expect(envPushFirst.elements.statusList.children.map((li) => li.textContent)).toEqual([
        'Đã đăng nhập (org-a), đang ghi 00:01',
      ]);
      envPushFirst.win.dispatch('pagehide');

      // 6. Initial heading focus runs ONCE when first state arrives via homeInit (later onHomeState pushes do not re-focus).
      const envInitFirst = createFakeDom();
      let pushState2: (s: HomeViewState) => void = () => undefined;
      envInitFirst.win.ludyDesktopBridge = {
        homeInit: async () => makeBaseState({ statusLines: ['Đã đăng nhập (org-a)'] }),
        homeAction: async () => true,
        homeRefreshAgenda: async () => [],
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRefreshPermissions: async () => null,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        onHomeState: (cb: (s: HomeViewState) => void) => {
          pushState2 = cb;
          return () => undefined;
        },
      };
      g.window = envInitFirst.win;
      g.document = envInitFirst.doc;
      bootHomeUi();
      await flush();
      expect(envInitFirst.elements.heading.focusedCount).toBe(1);

      pushState2(makeBaseState({ statusLines: ['Đã đăng nhập (org-a), cập nhật'] }));
      expect(envInitFirst.elements.heading.focusedCount).toBe(1);
      envInitFirst.win.dispatch('pagehide');

      // 7. If user already focused an interactive control before initial state arrives, bootHomeUi must not steal focus.
      const envKeepFocus = createFakeDom();
      let pushState3: (s: HomeViewState) => void = () => undefined;
      envKeepFocus.win.ludyDesktopBridge = {
        homeInit: async () => null,
        homeAction: async () => true,
        homeRefreshAgenda: async () => [],
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRefreshPermissions: async () => null,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        onHomeState: (cb: (s: HomeViewState) => void) => {
          pushState3 = cb;
          return () => undefined;
        },
      };
      envKeepFocus.doc.activeElement = envKeepFocus.elements.upcomingRefresh;
      g.window = envKeepFocus.win;
      g.document = envKeepFocus.doc;
      bootHomeUi();
      await flush();
      pushState3(makeBaseState({ statusLines: ['Đã đăng nhập (org-a)'] }));
      expect(envKeepFocus.elements.heading.focusedCount).toBe(0);
      expect(envKeepFocus.doc.activeElement).toBe(envKeepFocus.elements.upcomingRefresh);
      envKeepFocus.win.dispatch('pagehide');
    } finally {
      if (hasPrevWindow) g.window = prevWindow;
      else delete g.window;
      if (hasPrevDocument) g.document = prevDocument;
      else delete g.document;
    }
  });
});
