// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Chrome Extension live quick notes and [mm:ss] timestamp bookmarks during active recording (#8827):
// api.appendMeetingNote, chrome.storage.session helper, active-recording popup DOM UI (bookmark + Enter quick note + stop cleanup), and bilingual strings.
import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../src/api.ts';
import {
  LIVE_NOTES_SESSION_KEY,
  LIVE_NOTES_SESSION_MAX,
  appendSessionLiveNote,
  cleanQuickNoteText,
  clearSessionLiveNotes,
  formatElapsedStamp,
  loadSessionLiveNotes,
  type SessionStorageLike,
} from '../src/live-notes-session.ts';
import { RECORDING_KEY } from '../src/messages.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

const MEETING_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MEETING_ID = '22222222-2222-4222-8222-222222222222';

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeSessionArea(data: Record<string, unknown> = {}): SessionStorageLike & { data: Record<string, unknown> } {
  return {
    data,
    async get(key: string) {
      return key in data ? { [key]: data[key] } : {};
    },
    async set(items: Record<string, unknown>) {
      Object.assign(data, items);
    },
    async remove(key: string) {
      delete data[key];
    },
  };
}

describe('extension appendMeetingNote API (#8827)', () => {
  it('posts to /api/rpc/meetings/notesAppend with bearer auth, retries on 503/429, and omits text for bookmarks', async () => {
    const calls: Array<{ url: string; body: unknown; auth: string | null }> = [];
    let attempt = 0;
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (url, init) => {
      attempt += 1;
      const headers = new Headers(init?.headers);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null, auth: headers.get('authorization') });
      if (attempt === 1) {
        return jsonResponse(503, { code: 'UNAVAILABLE', message: 'Busy' });
      }
      return jsonResponse(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-14T16:40:00.000Z' } });
    });

    vi.useFakeTimers();
    try {
      const promise = client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 65 });
      await vi.advanceTimersByTimeAsync(1_500);
      const res = await promise;
      expect(res).toEqual({ meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-14T16:40:00.000Z' });
    } finally {
      vi.useRealTimers();
    }

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      url: 'https://api.ludy.vn/api/rpc/meetings/notesAppend',
      body: { json: { meetingId: MEETING_ID, elapsedSeconds: 65 } },
      auth: 'Bearer crx_tok',
    });

    await client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 120, text: 'Chốt giá 15tr' });
    expect(calls[2]?.body).toEqual({ json: { meetingId: MEETING_ID, elapsedSeconds: 120, text: 'Chốt giá 15tr' } });
  });

  it('rejects malformed or error responses cleanly', async () => {
    const badClient = createClient('https://api.ludy.vn', 'crx_tok', async () =>
      jsonResponse(200, { json: { meetingId: MEETING_ID, saved: false } }),
    );
    await expect(badClient.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 10 })).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
      status: 502,
    });

    const endedClient = createClient('https://api.ludy.vn', 'crx_tok', async () =>
      jsonResponse(409, { json: { code: 'MEETING_CAPTURE_ENDED', message: 'Ended' } }),
    );
    await expect(endedClient.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 10 })).rejects.toMatchObject({
      code: 'MEETING_CAPTURE_ENDED',
      status: 409,
    });
  });
});

describe('session-only live notes storage helper (#8827)', () => {
  it('formats timestamps, cleans control characters, caps to 20 entries per meetingId, and clears on stop', async () => {
    expect(formatElapsedStamp(0)).toBe('[00:00]');
    expect(formatElapsedStamp(65)).toBe('[01:05]');
    expect(formatElapsedStamp(3_661)).toBe('[1:01:01]');
    expect(cleanQuickNoteText('  Chốt\tgiá\r\n15tr\u0000\u0007  ')).toBe('Chốt giá 15tr');

    const session = makeSessionArea();
    for (let i = 0; i < LIVE_NOTES_SESSION_MAX + 3; i += 1) {
      await appendSessionLiveNote(session, MEETING_ID, {
        elapsedSeconds: i * 10,
        stamp: formatElapsedStamp(i * 10),
        text: `Note ${i}`,
        isBookmark: false,
        savedAt: '2026-12-14T16:40:00.000Z',
      });
    }
    const stored = await loadSessionLiveNotes(session, MEETING_ID);
    expect(stored).toHaveLength(LIVE_NOTES_SESSION_MAX);
    expect(stored[0]?.text).toBe('Note 3');
    expect(stored.at(-1)?.text).toBe(`Note ${LIVE_NOTES_SESSION_MAX + 2}`);

    // Another meetingId never sees entries from MEETING_ID.
    expect(await loadSessionLiveNotes(session, OTHER_MEETING_ID)).toEqual([]);

    await clearSessionLiveNotes(session);
    expect(session.data[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
    expect(await loadSessionLiveNotes(session, MEETING_ID)).toEqual([]);
  });
});

describe('bilingual live quick notes strings (#8827)', () => {
  it('keeps all live quick-note strings <= 75 chars without em dashes in both VI and EN', () => {
    const keys = [
      'recBookmark',
      'recQuickNoteLabel',
      'recQuickNotePlaceholder',
      'recQuickNoteSave',
      'recBookmarkSaved',
      'recNoteSaved',
      'recNoteTooLong',
      'recNoteEnded',
      'recNoteFailed',
      'recNotesListLabel',
    ] as const;
    for (const key of keys) {
      for (const dict of [VIETNAMESE, ENGLISH]) {
        const text = dict[key];
        expect(text.length, `${key}`).toBeGreaterThan(0);
        expect(text.length, `${key}`).toBeLessThanOrEqual(75);
        expect(text, `${key}`).not.toContain('\u2014');
      }
    }
  });
});

describe('extension popup active-recording bookmark and quick note UI (#8827)', () => {
  interface FakeEvent {
    key: string;
    prevented: boolean;
    preventDefault: () => void;
  }

  interface FakeNode {
    tag: string;
    id: string;
    className: string;
    value: string;
    disabled: boolean;
    hidden: boolean;
    attributes: Record<string, string>;
    children: Array<FakeNode | string>;
    listeners: Map<string, Array<(event?: FakeEvent) => void>>;
    isConnected: boolean;
    textContent: string;
    setAttribute: (k: string, v: string) => void;
    removeAttribute: (k: string) => void;
    append: (...items: Array<FakeNode | string>) => void;
    replaceChildren: (...items: Array<FakeNode | string>) => void;
    addEventListener: (event: string, cb: (event?: FakeEvent) => void) => void;
    after: () => void;
    remove: () => void;
    focus: () => void;
    click: () => void;
    pressKey: (key: string) => FakeEvent;
    setValue: (next: string) => void;
    textContentValue: () => string;
  }

  function makeFakeNode(tag: string, idMap: Map<string, FakeNode>): FakeNode {
    const node: FakeNode = {
      tag,
      id: '',
      className: '',
      value: '',
      disabled: false,
      hidden: false,
      attributes: {},
      children: [],
      listeners: new Map(),
      isConnected: false,
      get textContent() {
        return node.textContentValue();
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
        rebuildIds(node, idMap);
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
      pressKey(key) {
        const event: FakeEvent = {
          key,
          prevented: false,
          preventDefault() {
            event.prevented = true;
          },
        };
        for (const cb of node.listeners.get('keydown') ?? []) cb(event);
        return event;
      },
      setValue(next) {
        node.value = next;
        for (const cb of node.listeners.get('input') ?? []) cb();
      },
      textContentValue() {
        return node.children.map((c) => (typeof c === 'string' ? c : c.textContentValue())).join('');
      },
    };
    return node;
  }

  function markConnected(node: FakeNode, connected: boolean): void {
    node.isConnected = connected;
    for (const c of node.children) {
      if (typeof c !== 'string') markConnected(c, connected);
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

  const settle = async () => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it('appends bookmarks and Enter quick notes into session list and clears chrome.storage.session on stop', async () => {
    vi.resetModules();
    const idMap = new Map<string, FakeNode>();
    const root = makeFakeNode('div', idMap);
    root.id = 'root';
    root.isConnected = true;

    const sessionData: Record<string, unknown> = {};
    const startedAt = Date.now() - 65_000;
    const localData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        activeOrg: 'org-1',
        accounts: {
          'org-1': {
            orgId: 'org-1',
            orgSlug: 'demo',
            orgName: 'Demo',
            token: `crx_${'b'.repeat(43)}`,
            tokenId: 'tok-1',
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        },
        enabled: { meetings: true },
      },
      [RECORDING_KEY]: {
        meetingId: MEETING_ID,
        title: 'Họp triển khai',
        startedAt,
        orgId: 'org-1',
        address: 'https://api.ludy.vn',
        tokenId: 'tok-1',
      },
    };

    const appendedPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : idMap.get(id) ?? null),
      createElement: (tag: string) => makeFakeNode(tag, idMap),
    });
    vi.stubGlobal('IDBKeyRange', {
      bound: (lower: unknown, upper: unknown) => ({ lower, upper }),
    });
    vi.stubGlobal('indexedDB', {
      databases: async () => [],
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          onversionchange: null as null | (() => void),
          close: () => undefined,
          transaction: () => ({
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            error: null as null | Error,
            objectStore: () => ({
              getAll: () => {
                const req = { result: [] as unknown[], onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const openReq = { result: db, onsuccess: null as null | (() => void), onerror: null as null | (() => void), onupgradeneeded: null as null | (() => void) };
        queueMicrotask(() => openReq.onsuccess?.());
        return openReq;
      },
    });
    vi.stubGlobal('navigator', { language: 'vi', userAgent: 'Chrome', clipboard: { writeText: async () => undefined } });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/extension/me')) {
        return jsonResponse(200, {
          tokenId: 'tok-1',
          orgId: 'org-1',
          orgSlug: 'demo',
          orgName: 'Demo',
          scopes: ['meetings'],
          expiresAt: '2027-01-01T00:00:00.000Z',
          features: { meetings: true, agenda: false, notes: false },
        });
      }
      if (url.endsWith('/api/rpc/meetings/notesAppend')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> };
        appendedPayloads.push(parsed.json);
        return jsonResponse(200, {
          json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-14T16:45:00.000Z' },
        });
      }
      if (url.endsWith('/api/config')) {
        return jsonResponse(200, { uploads: 'direct', modules: ['meetings'] });
      }
      return jsonResponse(200, { json: {} });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      runtime: {
        getManifest: () => ({ web_accessible_resources: [] }),
        getURL: (p: string) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p}`,
        sendMessage: async (msg: { type?: string }) => {
          if (msg.type === 'stop') {
            delete localData[RECORDING_KEY];
            return { ok: true, uploaded: true, meetingId: MEETING_ID };
          }
          return { ok: false, reason: 'idle' };
        },
      },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in localData).map((k) => [k, localData[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(localData, items),
          remove: async (key: string) => {
            delete localData[key];
          },
        },
        session: makeSessionArea(sessionData),
      },
      permissions: {
        contains: async () => true,
        request: async () => true,
        remove: async () => true,
      },
      tabs: { query: async () => [{ id: 1, url: 'https://meet.google.com/abc' }], create: async () => undefined },
    });

    try {
      await import('../src/popup.ts');
      await settle();

      const bookmarkBtn = idMap.get('rec-bookmark');
      const noteInput = idMap.get('rec-note-input');
      const stopBtn = idMap.get('stop-recording');
      expect(bookmarkBtn).toBeDefined();
      expect(noteInput).toBeDefined();
      expect(stopBtn).toBeDefined();

      // 1-click bookmark
      bookmarkBtn!.click();
      await settle();
      expect(appendedPayloads).toHaveLength(1);
      expect(appendedPayloads[0]?.meetingId).toBe(MEETING_ID);
      expect('text' in (appendedPayloads[0] ?? {})).toBe(false);

      // Quick note submitted with Enter
      noteInput!.setValue('Chốt hợp đồng <script>alert(1)</script>');
      const enterEv = noteInput!.pressKey('Enter');
      expect(enterEv.prevented).toBe(true);
      await settle();

      expect(appendedPayloads).toHaveLength(2);
      expect(appendedPayloads[1]?.text).toBe('Chốt hợp đồng <script>alert(1)</script>');
      expect(noteInput!.value).toBe('');

      const listEl = idMap.get('rec-notes-list');
      expect(listEl?.hidden).toBe(false);
      expect(listEl?.textContentValue()).toContain('Chốt hợp đồng <script>alert(1)</script>');
      expect(listEl?.textContentValue()).toContain('★');
      expect(sessionData[LIVE_NOTES_SESSION_KEY]).toBeDefined();

      // Stopping recording clears session-only live notes automatically.
      stopBtn!.click();
      await settle();
      expect(sessionData[LIVE_NOTES_SESSION_KEY]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
