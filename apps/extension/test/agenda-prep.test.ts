// SPDX-License-Identifier: AGPL-3.0-only
// Popup & unit tests for the Extension "Sắp họp" Pre-Meeting Prep Card (#8914, #9716):
// lazy fetch, compact counts, Vietnam UTC+7 overdue badges, 1-click prep copy with stale-async/org-switch guards,
// collapsed recording options summary strip, and 1-click #agenda-refresh.
import { describe, expect, it, vi } from 'vitest';
import {
  formatAgendaPrepCounts,
  formatAgendaPrepForCopy,
  formatPrepShortDate,
  formatRecordingOptionsSummary,
  isPrepActionOverdue,
  vietnamTodayIso,
  type AgendaPrepItem,
} from '../src/agenda.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

const AGENDA_ID = '11111111-1111-4111-8111-111111111111';
const PREV_MEETING_ID = '22222222-2222-4222-8222-222222222222';

interface FakeNode {
  tag: string;
  id: string;
  className: string;
  type: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  hidden: boolean;
  lang: string;
  open: boolean;
  isConnected: boolean;
  attributes: Record<string, string>;
  children: Array<FakeNode | string>;
  listeners: Map<string, Array<() => void>>;
  setAttribute(k: string, v: string): void;
  removeAttribute(k: string): void;
  append(...items: Array<FakeNode | string>): void;
  replaceChildren(...items: Array<FakeNode | string>): void;
  addEventListener(event: string, cb: () => void): void;
  after(...items: Array<FakeNode | string>): void;
  remove(): void;
  focus(): void;
  click(): void;
  selectOption(next: string): void;
  textContent: string;
}

function markConnected(node: FakeNode, connected: boolean): void {
  node.isConnected = connected;
  for (const child of node.children) {
    if (typeof child !== 'string') markConnected(child, connected);
  }
}

function rebuildIds(root: FakeNode, idMap: Map<string, FakeNode>): void {
  idMap.clear();
  const visit = (n: FakeNode) => {
    if (n.id) idMap.set(n.id, n);
    for (const c of n.children) {
      if (typeof c !== 'string') visit(c);
    }
  };
  visit(root);
}

function makeFakeNode(tag: string, idMap: Map<string, FakeNode>): FakeNode {
  const node: FakeNode = {
    tag,
    id: '',
    className: '',
    type: '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    lang: '',
    open: false,
    isConnected: false,
    attributes: {},
    children: [],
    listeners: new Map(),
    get textContent() {
      return node.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
    },
    set textContent(next: string) {
      node.children = next ? [next] : [];
    },
    setAttribute(k, v) {
      node.attributes[k] = v;
      if (k === 'id') {
        node.id = v;
        idMap.set(v, node);
      } else if (k === 'class') {
        node.className = v;
      } else if (k === 'type') {
        node.type = v;
      } else if (k === 'value') {
        node.value = v;
      }
    },
    removeAttribute(k) {
      delete node.attributes[k];
    },
    append(...items) {
      for (const item of items) {
        node.children.push(item);
        if (typeof item !== 'string') markConnected(item, node.isConnected);
      }
    },
    replaceChildren(...items) {
      for (const child of node.children) {
        if (typeof child !== 'string') markConnected(child, false);
      }
      node.children = [];
      node.append(...items);
      if (node.id === 'root') rebuildIds(node, idMap);
    },
    addEventListener(event, cb) {
      const list = node.listeners.get(event) ?? [];
      list.push(cb);
      node.listeners.set(event, list);
    },
    after() {},
    remove() {},
    focus() {},
    click() {
      for (const cb of node.listeners.get('click') ?? []) cb();
    },
    selectOption(next) {
      node.value = next;
      for (const cb of node.listeners.get('change') ?? []) cb();
    },
  };
  return node;
}

function walkNodes(root: FakeNode): FakeNode[] {
  const out: FakeNode[] = [root];
  for (const child of root.children) {
    if (typeof child !== 'string') out.push(...walkNodes(child));
  }
  return out;
}

async function mountPopup(opts: {
  agendaNextEvents: unknown[] | (() => unknown[]);
  agendaPrepItems?: unknown[] | (() => unknown[]);
  clipboardWriteText?: (text: string) => Promise<void>;
  linkTargets?: { projects: Array<{ id: string; name: string }>; parties: Array<{ id: string; name: string }> };
  secondOrg?: boolean;
}) {
  vi.resetModules();
  const idMap = new Map<string, FakeNode>();
  const root = makeFakeNode('div', idMap);
  root.isConnected = true;
  root.setAttribute('id', 'root');

  const openedTabs: string[] = [];
  const fetchedPaths: string[] = [];
  const copiedTexts: string[] = [];
  const accounts: Record<string, { orgId: string; orgSlug: string; orgName: string; token: string; expiresAt: string; tokenId: string }> = {
    org1: {
      orgId: 'org1',
      orgSlug: 'dos',
      orgName: 'DOS',
      token: `crx_${'b'.repeat(43)}`,
      expiresAt: '2028-01-01T00:00:00Z',
      tokenId: 'tok-1',
    },
    ...(opts.secondOrg
      ? {
          org2: {
            orgId: 'org2',
            orgSlug: 'beta',
            orgName: 'Beta',
            token: `crx_${'c'.repeat(43)}`,
            expiresAt: '2028-01-01T00:00:00Z',
            tokenId: 'tok-2',
          },
        }
      : {}),
  };
  const storageData: Record<string, unknown> = {
    'ludy-extension-state': {
      appAddress: 'https://app.ludy.vn',
      apiAddress: 'https://api.ludy.vn',
      accounts,
      activeOrg: 'org1',
      enabled: { meetings: true },
    },
  };

  vi.stubGlobal('document', {
    documentElement: { lang: '' },
    activeElement: null,
    getElementById: (id: string) => (id === 'root' ? root : (idMap.get(id) ?? null)),
    createElement: (tag: string) => makeFakeNode(tag, idMap),
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  vi.stubGlobal('window', {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    close: () => undefined,
  });
  vi.stubGlobal('IDBKeyRange', {
    bound: (lower: unknown, upper: unknown) => ({ lower, upper }),
  });
  vi.stubGlobal('indexedDB', {
    databases: async () => [],
    open: () => {
      const db = {
        objectStoreNames: { contains: () => true },
        close: () => undefined,
        onversionchange: null as null | (() => void),
        transaction: () => {
          const tx = {
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            error: null as null | Error,
            objectStore: () => ({
              getAll: () => {
                const req = {
                  result: [] as unknown[],
                  onsuccess: null as null | (() => void),
                  onerror: null as null | (() => void),
                };
                queueMicrotask(() => {
                  req.onsuccess?.();
                  tx.oncomplete?.();
                });
                return req;
              },
            }),
          };
          return tx;
        },
      };
      const req = {
        result: db,
        onupgradeneeded: null as null | (() => void),
        onsuccess: null as null | (() => void),
        onerror: null as null | (() => void),
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  });
  vi.stubGlobal('navigator', {
    language: 'vi-VN',
    userAgent: 'TestBrowser',
    permissions: { query: async () => ({ state: 'granted' }) },
    clipboard: {
      writeText: async (text: string) => {
        copiedTexts.push(text);
        if (opts.clipboardWriteText) return opts.clipboardWriteText(text);
      },
    },
  });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    fetchedPaths.push(new URL(url).pathname);
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const matched = Object.values(accounts).find((acc) => auth === `Bearer ${acc.token}`) ?? accounts.org1!;
    if (url.endsWith('/api/extension/me')) {
      return new Response(
        JSON.stringify({
          tokenId: matched.tokenId,
          orgId: matched.orgId,
          orgSlug: matched.orgSlug,
          orgName: matched.orgName,
          scopes: ['meetings', 'agenda'],
          expiresAt: '2028-01-01T00:00:00Z',
          features: { meetings: true, agenda: true, notes: false },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/config')) {
      return new Response(JSON.stringify({ uploads: 'direct', modules: ['meetings'] }), { status: 200 });
    }
    if (url.endsWith('/api/rpc/meetings/linkTargets') && opts.linkTargets) {
      return new Response(JSON.stringify({ json: opts.linkTargets }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/api/rpc/meetings/agenda/next')) {
      const events = typeof opts.agendaNextEvents === 'function' ? opts.agendaNextEvents() : opts.agendaNextEvents;
      return new Response(
        JSON.stringify({
          json: {
            enabled: true,
            events,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/rpc/meetings/agenda/prep')) {
      const items = typeof opts.agendaPrepItems === 'function' ? opts.agendaPrepItems() : (opts.agendaPrepItems ?? []);
      return new Response(
        JSON.stringify({
          json: {
            enabled: true,
            items,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('chrome', {
    i18n: { getUILanguage: () => 'vi' },
    runtime: {
      getURL: (path: string) => `chrome-extension://test/${path}`,
      getManifest: () => ({ web_accessible_resources: [] }),
      sendMessage: async () => ({ ok: true }),
    },
    tabCapture: { getMediaStreamId: async () => 'stream-1' },
    identity: { getRedirectURL: () => 'https://test.chromiumapp.org/connect', launchWebAuthFlow: async () => '' },
    action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
    permissions: { contains: async () => true, request: async () => true, remove: async () => true },
    tabs: {
      query: async () => [],
      create: async ({ url }: { url: string }) => {
        openedTabs.push(url);
      },
    },
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(storageData, items);
        },
        remove: async (key: string) => {
          delete storageData[key];
        },
      },
      session: {
        get: async () => ({}),
        set: async () => undefined,
        remove: async () => undefined,
      },
    },
  });

  await import('../src/popup.ts');
  await vi.waitFor(
    () => {
      expect(root.children.length).toBeGreaterThan(0);
    },
    { timeout: 3_000, interval: 5 },
  );
  return { root, idMap, openedTabs, fetchedPaths, copiedTexts };
}

describe('extension popup Sắp họp Pre-Meeting Prep Card (#8914)', () => {
  it('lazily fetches agendaPrep, renders safe prep card under matching event, and opens validated Ludy URL', async () => {
    try {
      const { root, openedTabs, fetchedPaths } = await mountPopup({
        agendaNextEvents: [
          {
            id: AGENDA_ID,
            title: 'Họp giao ban',
            startsAt: '2026-12-15T03:00:00.000Z',
            endsAt: '2026-12-15T03:30:00.000Z',
            joinHost: 'meet.google.com',
          },
        ],
        agendaPrepItems: [
          {
            agendaId: AGENDA_ID,
            previousMeetingId: PREV_MEETING_ID,
            previousMeetingTitle: 'Họp giao ban tuần trước',
            previousMeetingDate: '2026-12-08T03:00:00.000Z',
            decisions: ['<script>alert(1)</script> Chốt báo giá'],
            openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-12-20' }],
          },
        ],
      });

      expect(fetchedPaths).toContain('/api/rpc/meetings/agenda/next');
      expect(fetchedPaths).toContain('/api/rpc/meetings/agenda/prep');

      const allNodes = walkNodes(root);
      const prepDetails = allNodes.find((n) => n.tag === 'details' && n.className === 'agenda-prep');
      expect(prepDetails).toBeDefined();
      expect(prepDetails?.open).toBe(true);
      const text = prepDetails?.textContent ?? '';
      expect(text).toContain('Chuẩn bị họp');
      expect(text).toContain('Họp giao ban tuần trước');
      expect(text).toContain('Việc còn dở');
      expect(text).toContain('Gửi hợp đồng');
      expect(text).toContain('Hạn 20/12');
      expect(text).toContain('Quyết định buổi trước');
      expect(text).toContain('<script>alert(1)</script> Chốt báo giá');
      expect(allNodes.some((n) => n.tag === 'script')).toBe(false);

      const openBtn = allNodes.find((n) => n.className.includes('agenda-prep-open'));
      expect(openBtn).toBeDefined();
      expect(openBtn?.textContent).toBe('Mở trên Ludy');
      openBtn?.click();
      await vi.waitFor(() => {
        expect(openedTabs).toEqual([`https://app.ludy.vn/dos/meetings/${PREV_MEETING_ID}`]);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('skips fetching agendaPrep lazily when there are no upcoming events', async () => {
    try {
      const { fetchedPaths } = await mountPopup({ agendaNextEvents: [] });
      expect(fetchedPaths).toContain('/api/rpc/meetings/agenda/next');
      expect(fetchedPaths).not.toContain('/api/rpc/meetings/agenda/prep');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('pure pre-meeting prep copy, Vietnam UTC+7 overdue, counts, and collapsed options helpers (#9716)', () => {
  const sampleItem: AgendaPrepItem = {
    agendaId: AGENDA_ID,
    previousMeetingId: PREV_MEETING_ID,
    previousMeetingTitle: 'Họp giao ban $& {date}',
    previousMeetingDate: '2026-12-08T03:00:00.000Z',
    decisions: ['Chốt ngân sách quý 4'],
    openActions: [
      { title: 'Gửi hợp đồng', dueDate: '2026-12-15' },
      { title: 'Xác nhận lịch triển khai', dueDate: '2026-12-18' },
      { title: 'Gọi lại đối tác', dueDate: null },
    ],
  };

  it('computes Vietnam UTC+7 calendar date and overdue status deterministically', () => {
    expect(vietnamTodayIso(Date.parse('2026-12-17T16:59:59.000Z'))).toBe('2026-12-17');
    expect(vietnamTodayIso(Date.parse('2026-12-17T17:00:00.000Z'))).toBe('2026-12-18');
    expect(vietnamTodayIso(Number.NaN)).toBe('');
    expect(vietnamTodayIso(Number.POSITIVE_INFINITY)).toBe('');
    expect(vietnamTodayIso(1e20)).toBe('');
    // 4-digit year bounds (0001..9999) in Vietnam UTC+7 (#10641).
    expect(vietnamTodayIso(Date.parse('0000-12-31T16:59:59.000Z'))).toBe('');
    expect(vietnamTodayIso(Date.parse('0000-12-31T17:00:00.000Z'))).toBe('0001-01-01');
    expect(vietnamTodayIso(Date.parse('9999-12-31T16:59:59.000Z'))).toBe('9999-12-31');
    expect(vietnamTodayIso(Date.parse('9999-12-31T17:00:00.000Z'))).toBe('');
    const negativeYearMs = new Date(0).setUTCFullYear(-100, 0, 1);
    expect(vietnamTodayIso(negativeYearMs)).toBe('');

    expect(isPrepActionOverdue('2026-12-17', '2026-12-18')).toBe(true);
    expect(isPrepActionOverdue('2026-12-18', '2026-12-18')).toBe(false);
    expect(isPrepActionOverdue('2026-12-19', '2026-12-18')).toBe(false);
    // ISO timestamp boundary in UTC+7: 16:59Z is Dec 17 23:59 VN (overdue); 17:00Z is Dec 18 00:00 VN (today).
    expect(isPrepActionOverdue('2026-12-17T16:59:59.000Z', '2026-12-18')).toBe(true);
    expect(isPrepActionOverdue('2026-12-17T17:00:00.000Z', '2026-12-18')).toBe(false);
    // Invalid dates fail safely to false.
    expect(isPrepActionOverdue(null, '2026-12-18')).toBe(false);
    expect(isPrepActionOverdue('', '2026-12-18')).toBe(false);
    expect(isPrepActionOverdue('2026-02-30', '2026-12-18')).toBe(false);
    expect(isPrepActionOverdue('2026-12-10', 'not-a-date')).toBe(false);
    expect(formatPrepShortDate('2026-12-20')).toBe('20/12');
    expect(formatPrepShortDate('2024-02-29')).toBe('29/02');
    expect(formatPrepShortDate('2026-12-17T17:00:00.000Z')).toBe('18/12');
    // Impossible calendar dates never render fake DD/MM or rolled-over dates (#10133).
    expect(formatPrepShortDate('2026-02-31')).toBe('2026-02-31');
    expect(formatPrepShortDate('2026-02-29')).toBe('2026-02-29');
    expect(formatPrepShortDate('2026-13-45')).toBe('2026-13-45');
    expect(formatPrepShortDate('2026-02-31T00:00:00Z')).toBe('2026-02-31T00:00');
    expect(formatPrepShortDate('2026-02-31t00:00:00Z')).toBe('2026-02-31t00:00');
    expect(formatPrepShortDate('foo 1')).toBe('foo 1');
    expect(formatPrepShortDate('TBD\r\n\u202E\u0007 soon')).toBe('TBD soon');
    expect(formatPrepShortDate('   \u202E\u0007\n   ')).toBe('');
    expect(formatPrepShortDate('')).toBe('');
    const longEmojiDate = formatPrepShortDate('🔥'.repeat(20));
    expect(longEmojiDate).toBe('🔥'.repeat(16));
    expect(longEmojiDate.isWellFormed()).toBe(true);
    expect(isPrepActionOverdue('2026-02-31T00:00:00Z', '2026-12-18')).toBe(false);
    expect(isPrepActionOverdue('2026-02-31t00:00:00Z', '2026-12-18')).toBe(false);
    expect(isPrepActionOverdue('foo 1', '2026-12-18')).toBe(false);
    // Impossible ISO clock/offset values and out-of-range years fail safely without rollover (#10641).
    expect(isPrepActionOverdue('2026-05-01T24:00:00Z', '2026-12-18')).toBe(false);
    expect(isPrepActionOverdue('2026-05-01T12:60:00Z', '2026-12-18')).toBe(false);
    expect(isPrepActionOverdue('2026-05-01T10:00:00+25:00', '2026-12-18')).toBe(false);
    expect(formatPrepShortDate('2026-05-01T24:00:00Z')).toBe('2026-05-01T24:00');
    expect(formatPrepShortDate('2026-05-01T10:00:00+25:00')).toBe('2026-05-01T10:00');
    expect(formatPrepShortDate('9999-12-31T17:00:00Z')).toBe('9999-12-31T17:00');
    expect(formatPrepShortDate(`TBD\uD800\u200B\uFEFF${String.fromCodePoint(0xe0041)}`)).toBe('TBD');
    expect(formatPrepShortDate('\u200B\u2800\u3164\uFFA0\uFEFF\uD800')).toBe('');
  });

  it('formats compact VI/EN prep summary counts and clean plain-text copy briefs with zero em dashes', () => {
    const viCountLabels = {
      actionOne: VIETNAMESE.agendaPrepCountActionOne,
      actionMany: VIETNAMESE.agendaPrepCountActionMany,
      decisionOne: VIETNAMESE.agendaPrepCountDecisionOne,
      decisionMany: VIETNAMESE.agendaPrepCountDecisionMany,
    };
    const enCountLabels = {
      actionOne: ENGLISH.agendaPrepCountActionOne,
      actionMany: ENGLISH.agendaPrepCountActionMany,
      decisionOne: ENGLISH.agendaPrepCountDecisionOne,
      decisionMany: ENGLISH.agendaPrepCountDecisionMany,
    };

    expect(formatAgendaPrepCounts(sampleItem, viCountLabels)).toBe('3 việc · 1 quyết định');
    expect(formatAgendaPrepCounts(sampleItem, enCountLabels)).toBe('3 items · 1 decision');
    expect(
      formatAgendaPrepCounts(
        { openActions: [{ title: 'A', dueDate: null }], decisions: ['D1', 'D2'] },
        enCountLabels,
      ),
    ).toBe('1 item · 2 decisions');
    expect(formatAgendaPrepCounts({ openActions: [], decisions: ['D1'] }, enCountLabels)).toBe('1 decision');
    expect(formatAgendaPrepCounts({ openActions: [], decisions: [] }, enCountLabels)).toBe('');

    const viCopied = formatAgendaPrepForCopy(
      sampleItem,
      {
        title: VIETNAMESE.agendaPrepTitle,
        from: VIETNAMESE.agendaPrepFrom,
        actionsHeading: VIETNAMESE.agendaPrepActions,
        decisionsHeading: VIETNAMESE.agendaPrepDecisions,
        due: VIETNAMESE.agendaPrepDue,
        overdue: VIETNAMESE.agendaPrepOverdue,
      },
      { todayIso: '2026-12-18' },
    );
    expect(viCopied).toBe(
      [
        'Chuẩn bị họp - Từ: Họp giao ban $& {date} (08/12)',
        '',
        'Việc còn dở:',
        '- Gửi hợp đồng (Hạn 15/12, Quá hạn)',
        '- Xác nhận lịch triển khai (Hạn 18/12)',
        '- Gọi lại đối tác',
        '',
        'Quyết định buổi trước:',
        '- Chốt ngân sách quý 4',
      ].join('\n'),
    );
    expect(viCopied).not.toContain('\u2014');

    const enCopied = formatAgendaPrepForCopy(
      sampleItem,
      {
        title: ENGLISH.agendaPrepTitle,
        from: ENGLISH.agendaPrepFrom,
        actionsHeading: ENGLISH.agendaPrepActions,
        decisionsHeading: ENGLISH.agendaPrepDecisions,
        due: ENGLISH.agendaPrepDue,
        overdue: ENGLISH.agendaPrepOverdue,
      },
      { todayIso: '2026-12-18' },
    );
    expect(enCopied).toContain('Meeting prep - From: Họp giao ban $& {date} (08/12)');
    expect(enCopied).toContain('- Gửi hợp đồng (Due 15/12, Overdue)');
    expect(enCopied).toContain('- Xác nhận lịch triển khai (Due 18/12)');
    expect(enCopied).not.toContain('\u2014');

    expect(
      formatAgendaPrepForCopy(
        { ...sampleItem, openActions: [], decisions: [] },
        {
          title: ENGLISH.agendaPrepTitle,
          from: ENGLISH.agendaPrepFrom,
          actionsHeading: ENGLISH.agendaPrepActions,
          decisionsHeading: ENGLISH.agendaPrepDecisions,
          due: ENGLISH.agendaPrepDue,
          overdue: ENGLISH.agendaPrepOverdue,
        },
        { todayIso: '2026-12-18' },
      ),
    ).toBe('');

    // Control and bidi override characters are stripped from copied prep output and options summary (#10133).
    const sanitizedCopy = formatAgendaPrepForCopy(
      {
        ...sampleItem,
        previousMeetingTitle: 'Họp\r\ntuần\u202E\u0007 trước\u2066\u2069',
        decisions: ['Chốt\u200F\u202E giá\u009F\u061C'],
        openActions: [
          { title: 'Gửi\u200E\u202A hợp đồng\u0000', dueDate: '2026-12-15' },
          { title: 'Rà soát\u202B', dueDate: '\u202E\u0007' },
        ],
      },
      {
        title: VIETNAMESE.agendaPrepTitle,
        from: VIETNAMESE.agendaPrepFrom,
        actionsHeading: VIETNAMESE.agendaPrepActions,
        decisionsHeading: VIETNAMESE.agendaPrepDecisions,
        due: VIETNAMESE.agendaPrepDue,
        overdue: VIETNAMESE.agendaPrepOverdue,
      },
      { todayIso: '2026-12-18' },
    );
    expect(sanitizedCopy).toBe(
      [
        'Chuẩn bị họp - Từ: Họp tuần trước (08/12)',
        '',
        'Việc còn dở:',
        '- Gửi hợp đồng (Hạn 15/12, Quá hạn)',
        '- Rà soát',
        '',
        'Quyết định buổi trước:',
        '- Chốt giá',
      ].join('\n'),
    );

    // Label hygiene, empty-title fromArg without leading space, and omitting dangling " - <fromLine>" (#10641).
    const tagChars = String.fromCodePoint(0xe0001, 0xe007f);
    const dirtyLabels = {
      title: `Chuẩn bị\r\nhọp\u202E\u0007\uD800${tagChars}`,
      from: 'Từ:\u200B {title}\u200F\uFEFF',
      actionsHeading: 'Việc\n còn dở\u2800\u3164',
      decisionsHeading: 'Quyết định\u00AD\u034F buổi trước\uFFA0',
      due: 'Hạn\u2060 {date}\uFFF9',
      overdue: 'Quá\t hạn\u200D',
    };
    const dirtyLabelsOutput = formatAgendaPrepForCopy(
      {
        ...sampleItem,
        previousMeetingTitle: 'Họp tuần trước',
        previousMeetingDate: '2026-05-15',
        decisions: ['Chốt giá'],
        openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-05-10' }],
      },
      dirtyLabels,
      { todayIso: '2026-05-18' },
    );
    expect(dirtyLabelsOutput).toBe(
      [
        'Chuẩn bị họp - Từ: Họp tuần trước (15/05)',
        '',
        'Việc còn dở:',
        '- Gửi hợp đồng (Hạn 10/05, Quá hạn)',
        '',
        'Quyết định buổi trước:',
        '- Chốt giá',
      ].join('\n'),
    );
    expect(dirtyLabelsOutput.isWellFormed()).toBe(true);

    const emptyTitleWithDate = formatAgendaPrepForCopy(
      {
        ...sampleItem,
        previousMeetingTitle: ' \u200B\uFEFF\uD800 ',
        previousMeetingDate: '2026-05-15',
        decisions: ['Chốt giá'],
        openActions: [],
      },
      {
        title: VIETNAMESE.agendaPrepTitle,
        from: VIETNAMESE.agendaPrepFrom,
        actionsHeading: VIETNAMESE.agendaPrepActions,
        decisionsHeading: VIETNAMESE.agendaPrepDecisions,
        due: VIETNAMESE.agendaPrepDue,
        overdue: VIETNAMESE.agendaPrepOverdue,
      },
      { todayIso: '2026-05-18' },
    );
    expect(emptyTitleWithDate).toBe(
      ['Chuẩn bị họp - Từ: 15/05', '', 'Quyết định buổi trước:', '- Chốt giá'].join('\n'),
    );

    const emptyTitleAndDate = formatAgendaPrepForCopy(
      {
        ...sampleItem,
        previousMeetingTitle: '',
        previousMeetingDate: '\u200B\u202E',
        decisions: ['Chốt giá'],
        openActions: [],
      },
      {
        title: VIETNAMESE.agendaPrepTitle,
        from: VIETNAMESE.agendaPrepFrom,
        actionsHeading: VIETNAMESE.agendaPrepActions,
        decisionsHeading: VIETNAMESE.agendaPrepDecisions,
        due: VIETNAMESE.agendaPrepDue,
        overdue: VIETNAMESE.agendaPrepOverdue,
      },
      { todayIso: '2026-05-18' },
    );
    expect(emptyTitleAndDate).toBe(
      ['Chuẩn bị họp', '', 'Quyết định buổi trước:', '- Chốt giá'].join('\n'),
    );
  });

  it('builds collapsed recording options summary strip with optional linked targets', () => {
    expect(
      formatRecordingOptionsSummary({
        templateLabel: VIETNAMESE.summaryTemplates.general,
        languageLabel: VIETNAMESE.meetingLanguages.vi,
        visibilityLabel: VIETNAMESE.meetingVisibilities.attendees,
      }),
    ).toBe('Tóm tắt chung · Tiếng Việt · Chỉ người tham dự');
    expect(
      formatRecordingOptionsSummary({
        templateLabel: ENGLISH.summaryTemplates.customer,
        languageLabel: ENGLISH.meetingLanguages.en,
        visibilityLabel: ENGLISH.meetingVisibilities.org,
        projectName: 'Project\u202E Alpha\u0007',
        partyName: 'Acme\u200F Corp\u2066',
      }),
    ).toBe('Customer meeting · English · Organization · Project Alpha · Acme Corp');
  });
});

describe('popup prep copy, overdue badges, #agenda-refresh, and collapsed options summary DOM (#9716)', () => {
  it('renders summary counts, overdue badges, 1-click prep copy with stale-async/org-switch guard, and clipboard error fallback', async () => {
    let resolveClip: (() => void) | null = null;
    let clipMode: 'resolve' | 'reject' | 'defer' = 'resolve';
    try {
      const { root, idMap, copiedTexts } = await mountPopup({
        secondOrg: true,
        clipboardWriteText: async () => {
          if (clipMode === 'reject') throw new Error('clipboard denied');
          if (clipMode === 'defer') {
            await new Promise<void>((resolve) => {
              resolveClip = resolve;
            });
          }
        },
        agendaNextEvents: [
          {
            id: AGENDA_ID,
            title: 'Họp giao ban',
            startsAt: '2026-12-18T03:00:00.000Z',
            endsAt: '2026-12-18T03:30:00.000Z',
            joinHost: 'meet.google.com',
          },
        ],
        agendaPrepItems: [
          {
            agendaId: AGENDA_ID,
            previousMeetingId: PREV_MEETING_ID,
            previousMeetingTitle: 'Họp tuần trước',
            previousMeetingDate: '2026-12-11T03:00:00.000Z',
            decisions: ['Chốt giá'],
            openActions: [
              { title: 'Việc quá hạn', dueDate: '2020-01-05' },
              { title: 'Việc sắp tới', dueDate: '2099-12-20' },
            ],
          },
        ],
      });

      const allNodes = walkNodes(root);
      const countBadge = allNodes.find((n) => n.className === 'agenda-prep-counts');
      expect(countBadge?.textContent).toBe('2 việc · 1 quyết định');

      const overdueBadges = allNodes.filter((n) => n.className === 'agenda-prep-overdue');
      expect(overdueBadges).toHaveLength(1);
      expect(overdueBadges[0]?.textContent).toBe(VIETNAMESE.agendaPrepOverdue);

      const copyBtn = allNodes.find((n) => n.tag === 'button' && n.className.split(/\s+/).includes('agenda-prep-copy'));
      const copyStatus = allNodes.find((n) => n.className.split(/\s+/).includes('agenda-prep-copy-status'));
      expect(copyBtn?.textContent).toBe(VIETNAMESE.agendaPrepCopy);
      expect(copyStatus?.attributes.role).toBe('status');
      expect(copyStatus?.attributes['aria-live']).toBe('polite');
      expect(copyStatus?.hidden).toBe(true);

      // 1. Copy succeeds and announces status.
      copyBtn!.click();
      await vi.waitFor(() => {
        expect(copyStatus?.hidden).toBe(false);
        expect(copyStatus?.textContent).toBe(VIETNAMESE.agendaPrepCopied);
      });
      expect(copiedTexts[0]).toContain('Việc quá hạn (Hạn 05/01, Quá hạn)');
      expect(copiedTexts[0]).toContain('Việc sắp tới (Hạn 20/12)');
      expect(copiedTexts[0]).not.toContain('Việc sắp tới (Hạn 20/12, Quá hạn)');

      // 2. Copy failure announces error status.
      clipMode = 'reject';
      copyBtn!.click();
      await vi.waitFor(() => {
        expect(copyStatus?.textContent).toBe(VIETNAMESE.agendaPrepCopyFailed);
        expect(copyStatus?.className).toContain('is-error');
      });

      // 3. Stale async guard: switching org while clipboard write is pending suppresses stale status write.
      clipMode = 'defer';
      copyBtn!.click();
      await vi.waitFor(() => {
        expect(resolveClip).not.toBeNull();
      });
      idMap.get('org')!.selectOption('org2');
      await vi.waitFor(() => {
        const nextStatus = walkNodes(root).find((n) => n.className.includes('agenda-prep-copy-status'));
        expect(nextStatus).toBeDefined();
        expect(nextStatus).not.toBe(copyStatus);
      });
      const prevStatusText = copyStatus!.textContent;
      resolveClip!();
      await Promise.resolve();
      await Promise.resolve();
      expect(copyStatus!.textContent).toBe(prevStatusText);
      const activeStatus = walkNodes(root).find((n) => n.className.includes('agenda-prep-copy-status'));
      expect(activeStatus?.hidden).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refreshes agenda and prep caches on 1-click #agenda-refresh and updates collapsed #recording-options-summary live', async () => {
    let agendaCall = 0;
    const projectId = '33333333-3333-4333-8333-333333333333';
    const partyId = '44444444-4444-4444-8444-444444444444';
    try {
      const { root, idMap, fetchedPaths } = await mountPopup({
        linkTargets: {
          projects: [{ id: projectId, name: 'Dự án Alpha' }],
          parties: [{ id: partyId, name: 'Công ty Beta' }],
        },
        agendaNextEvents: () => {
          agendaCall += 1;
          return [
            {
              id: AGENDA_ID,
              title: agendaCall === 1 ? 'Họp buổi sáng' : 'Họp buổi chiều',
              startsAt: '2026-12-18T03:00:00.000Z',
              endsAt: '2026-12-18T03:30:00.000Z',
              joinHost: 'meet.google.com',
            },
          ];
        },
        agendaPrepItems: () => [
          {
            agendaId: AGENDA_ID,
            previousMeetingId: PREV_MEETING_ID,
            previousMeetingTitle: agendaCall === 1 ? 'Biên bản lần 1' : 'Biên bản lần 2',
            previousMeetingDate: '2026-12-11T03:00:00.000Z',
            decisions: ['Quyết định A'],
            openActions: [],
          },
        ],
      });

      // Collapsed recording options summary reflects defaults and updates live on select changes.
      const optionsSummary = idMap.get('recording-options-summary');
      expect(optionsSummary?.textContent).toBe('Tóm tắt chung · Tiếng Việt · Chỉ người tham dự');
      idMap.get('summary-template')!.selectOption('customer');
      idMap.get('meeting-language')!.selectOption('en');
      idMap.get('meeting-visibility')!.selectOption('org');
      idMap.get('link-project')!.selectOption(projectId);
      idMap.get('link-party')!.selectOption(partyId);
      expect(optionsSummary?.textContent).toBe('Họp khách hàng · Tiếng Anh · Toàn tổ chức · Dự án Alpha · Công ty Beta');

      // Initial agenda fetch happened once; clicking #agenda-refresh clears caches and re-fetches both endpoints.
      expect(fetchedPaths.filter((p) => p === '/api/rpc/meetings/agenda/next')).toHaveLength(1);
      expect(fetchedPaths.filter((p) => p === '/api/rpc/meetings/agenda/prep')).toHaveLength(1);
      expect(root.textContent).toContain('Họp buổi sáng');
      expect(root.textContent).toContain('Biên bản lần 1');

      const refreshBtn = idMap.get('agenda-refresh');
      expect(refreshBtn?.textContent).toBe(VIETNAMESE.agendaRefresh);
      expect(refreshBtn?.attributes['aria-label']).toBe(`${VIETNAMESE.agendaRefresh}: ${VIETNAMESE.agendaTitle}`);
      refreshBtn!.click();

      await vi.waitFor(() => {
        expect(root.textContent).toContain('Họp buổi chiều');
        expect(root.textContent).toContain('Biên bản lần 2');
        expect(idMap.get('agenda-refresh')?.disabled).toBe(false);
        expect(idMap.get('agenda-refresh')?.textContent).toBe(VIETNAMESE.agendaRefresh);
      });
      expect(fetchedPaths.filter((p) => p === '/api/rpc/meetings/agenda/next')).toHaveLength(2);
      expect(fetchedPaths.filter((p) => p === '/api/rpc/meetings/agenda/prep')).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
