// SPDX-License-Identifier: AGPL-3.0-only
// Email in the user's own Outlook folders is synced after the system folders, a bounded number per pass (#13844).
import { describe, expect, it } from 'vitest';
import { LudyMailOutlookConnector } from '../src/index.ts';

const GRAPH = 'https://graph.microsoft.com/v1.0/me/mailFolders';

interface FakeFolder {
  id: string;
  name: string;
  parent?: string;
  wellKnown?: string;
  /** HTTP status of the delta request, when it fails. */
  deltaStatus?: number;
}

interface FakeMessage {
  id: string;
  isDraft?: boolean;
  receivedDateTime?: string;
}

const SYSTEM: FakeFolder[] = [
  { id: 'inbox-1', name: 'Hộp thư đến', wellKnown: 'inbox' },
  { id: 'drafts-1', name: 'Thư nháp', wellKnown: 'drafts' },
  { id: 'trash-1', name: 'Mục đã xóa', wellKnown: 'deleteditems' },
  { id: 'outbox-1', name: 'Hộp thư đi', wellKnown: 'outbox' },
  { id: 'sync-1', name: 'Sự cố đồng bộ', wellKnown: 'syncissues' },
];

function fakeGraph(opts: {
  folders: FakeFolder[];
  messages?: Record<string, FakeMessage[]>;
  deltaMessages?: Record<string, FakeMessage[]>;
  lookupStatus?: Record<string, number>;
  mimeStatus?: Record<string, number>;
  tokenPadding?: number;
}) {
  const deltaReads: string[] = [];
  const deltaUrls: string[] = [];
  const reply = (status: number, body: unknown) => ({
    status,
    headers: {},
    body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'),
  });
  const requestFn = async (url: string) => {
    const lookup = /\/mailFolders\/([a-z]+)\?\$select=id$/.exec(url)?.[1];
    if (lookup) {
      const failed = opts.lookupStatus?.[lookup];
      if (failed) return reply(failed, {});
      const hit = opts.folders.find((f) => f.wellKnown === lookup);
      return hit ? reply(200, { id: hit.id }) : reply(404, {});
    }
    const mime = /\/me\/messages\/([^/]+)\/\$value$/.exec(url)?.[1];
    if (mime) return reply(opts.mimeStatus?.[mime] ?? 200, `Subject: ${mime}\r\n\r\nBody`);
    const delta = /\/mailFolders\/([^/]+)\/messages\/delta\?(.*)$/.exec(url);
    if (delta) {
      const id = decodeURIComponent(delta[1]!);
      deltaReads.push(id);
      deltaUrls.push(url);
      const status = opts.folders.find((f) => f.id === id)?.deltaStatus;
      if (status) return reply(status, {});
      const isDelta = delta[2]!.startsWith('$deltatoken=');
      const source = isDelta ? (opts.deltaMessages?.[id] ?? []) : (opts.messages?.[id] ?? []);
      const value = source.map((m) => ({ conversationId: `c-${m.id}`, isRead: false, parentFolderId: id, ...m }));
      return reply(200, {
        value,
        '@odata.deltaLink': `${GRAPH}/${encodeURIComponent(id)}/messages/delta?$deltatoken=${'x'.repeat(opts.tokenPadding ?? 1)}`,
      });
    }
    const parent = /\/mailFolders\/([^/]+)\/childFolders\?/.exec(url)?.[1];
    return reply(200, {
      value: opts.folders
        .filter((f) => f.parent === parent)
        .map((f) => ({
          id: f.id,
          displayName: f.name,
          childFolderCount: opts.folders.filter((c) => c.parent === f.id).length,
        })),
    });
  };
  return {
    deltaReads,
    deltaUrls,
    connector: new LudyMailOutlookConnector({ clientId: 'c', clientSecret: 's', requestFn: requestFn as never }),
  };
}

function userFolders(count: number): FakeFolder[] {
  return Array.from({ length: count }, (_, i) => ({ id: `user-${i}`, name: `Khách ${i}` }));
}

function linkedFolders(cursor: string | null): string[] {
  return Object.keys((JSON.parse(cursor ?? '{}') as { folderDeltaLinks: Record<string, string> }).folderDeltaLinks);
}

describe('Outlook sync of the user own folders (#13844)', () => {
  it('reads user folders and subfolders after the system folders and leaves the direction to the sender', async () => {
    const { connector, deltaReads } = fakeGraph({
      folders: [...SYSTEM, { id: 'cust-1', name: 'Khách hàng' }, { id: 'cust-2', name: 'An Phát', parent: 'inbox-1' }],
      messages: { 'inbox-1': [{ id: 'm-in' }], 'cust-1': [{ id: 'm-c1' }], 'cust-2': [{ id: 'm-c2' }] },
    });
    const batch = await connector.syncIncremental('tok', null);
    expect(deltaReads.slice(0, 2)).toEqual(['inbox-1', 'trash-1']);
    expect(deltaReads.slice(2).sort()).toEqual(['cust-1', 'cust-2']);
    const byId = new Map(batch.upserts.map((m) => [m.providerMessageId, m]));
    expect([...byId.keys()].sort()).toEqual(['m-c1', 'm-c2', 'm-in']);
    expect(byId.get('m-in')?.direction).toBe('inbound');
    expect(byId.get('m-c1')?.direction).toBeUndefined();
    expect(byId.get('m-c1')?.providerFolderIds).toEqual(['cust-1']);
  });

  it('never reads drafts, the outbox, sync issues, or folders inside them or inside deleted items', async () => {
    const { connector, deltaReads } = fakeGraph({
      folders: [
        ...SYSTEM,
        { id: 'in-drafts', name: 'A', parent: 'drafts-1' },
        { id: 'in-trash', name: 'B', parent: 'trash-1' },
        { id: 'in-trash-deep', name: 'C', parent: 'in-trash' },
        { id: 'in-sync', name: 'D', parent: 'sync-1' },
        { id: 'cust-1', name: 'E' },
      ],
      messages: { 'cust-1': [{ id: 'm-draft', isDraft: true }, { id: 'm-ok', isDraft: false }] },
    });
    const batch = await connector.syncIncremental('tok', null);
    expect(deltaReads).toEqual(['inbox-1', 'trash-1', 'cust-1']);
    expect(batch.upserts.map((m) => m.providerMessageId)).toEqual(['m-ok']);
  });

  it('reads at most 10 user folders a pass, in turn, with the system folders on every pass', async () => {
    const { connector, deltaReads } = fakeGraph({ folders: [...SYSTEM, ...userFolders(23)] });
    let cursor: string | null = null;
    const passes: string[][] = [];
    for (let pass = 0; pass < 3; pass += 1) {
      deltaReads.length = 0;
      cursor = (await connector.syncIncremental('tok', cursor)).nextCursor;
      expect(deltaReads.slice(0, 2)).toEqual(['inbox-1', 'trash-1']);
      passes.push(deltaReads.slice(2));
    }
    expect(passes.map((p) => p.length)).toEqual([10, 10, 10]);
    expect(passes[1]![0]).toBe('user-10');
    expect(new Set(passes.flat()).size).toBe(23);
  });

  it('resumes messages of a user folder left over by the cap, still without a direction', async () => {
    const { connector } = fakeGraph({
      folders: [...SYSTEM, { id: 'cust-1', name: 'Khách hàng' }],
      messages: { 'cust-1': [{ id: 'm-1' }, { id: 'm-d', isDraft: true }, { id: 'm-2' }] },
    });
    const first = await connector.syncIncremental('tok', null, { maxMessages: 1 });
    expect(first.upserts.map((m) => m.providerMessageId)).toEqual(['m-1']);
    const second = await connector.syncIncremental('tok', first.nextCursor, { maxMessages: 1 });
    expect(second.upserts.map((m) => m.providerMessageId)).toEqual(['m-2']);
    expect(second.upserts[0]?.direction).toBeUndefined();
  });

  it('keeps the rest of the mailbox when Microsoft refuses one user folder, or fails on one', async () => {
    const refused = fakeGraph({
      folders: [...SYSTEM, { id: 'bad', name: 'A', deltaStatus: 400 }, { id: 'good', name: 'B' }],
      messages: { 'inbox-1': [{ id: 'm-in' }], good: [{ id: 'm-good' }] },
    });
    const a = await refused.connector.syncIncremental('tok', null);
    expect(a.upserts.map((m) => m.providerMessageId)).toEqual(['m-in', 'm-good']);
    expect(linkedFolders(a.nextCursor)).not.toContain('bad');

    const failing = fakeGraph({
      folders: [...SYSTEM, { id: 'cust-1', name: 'A' }],
      messages: { 'inbox-1': [{ id: 'm-in' }], 'cust-1': [{ id: 'm-bad' }] },
      mimeStatus: { 'm-bad': 503 },
    });
    const b = await failing.connector.syncIncremental('tok', null);
    expect(b.upserts.map((m) => m.providerMessageId)).toEqual(['m-in']);
    // The message that failed waits in the cursor for a later pass.
    expect(b.nextCursor).toContain('m-bad');

    const expired = fakeGraph({ folders: [...SYSTEM, { id: 'cust-1', name: 'A', deltaStatus: 401 }] });
    await expect(expired.connector.syncIncremental('tok', null)).rejects.toMatchObject({ code: 'OAUTH_EXPIRED' });
    const systemDown = fakeGraph({ folders: [{ ...SYSTEM[0]!, deltaStatus: 503 }] });
    await expect(systemDown.connector.syncIncremental('tok', null)).rejects.toMatchObject({ code: 'MAILBOX_SYNC_FAILED' });
  });

  it('gives up on one message Microsoft refuses and never lets a failing one hold up the Inbox', async () => {
    const folders = [...SYSTEM, { id: 'cust-1', name: 'A' }];
    const refused = fakeGraph({
      folders,
      messages: { 'cust-1': [{ id: 'm-bad' }, { id: 'm-ok' }] },
      mimeStatus: { 'm-bad': 403 },
    });
    expect((await refused.connector.syncIncremental('tok', null)).upserts.map((m) => m.providerMessageId)).toEqual(['m-ok']);

    const failing = fakeGraph({
      folders,
      messages: { 'inbox-1': [{ id: 'm-in' }], 'cust-1': [{ id: 'm-bad' }, { id: 'm-ok' }] },
      mimeStatus: { 'm-bad': 500 },
    });
    let cursor: string | null = null;
    const got: string[] = [];
    for (let pass = 0; pass < 13; pass += 1) {
      failing.deltaReads.length = 0;
      const batch = await failing.connector.syncIncremental('tok', cursor);
      cursor = batch.nextCursor;
      got.push(...batch.upserts.map((m) => m.providerMessageId));
      expect(failing.deltaReads).toContain('inbox-1');
      if (pass === 1) expect(got).toEqual(['m-in', 'm-ok']);
      if (pass < 11) expect(cursor).toContain('m-bad');
    }
    expect(got).toEqual(['m-in', 'm-ok']);
    expect(cursor).not.toContain('m-bad');

    const throttled = fakeGraph({ folders, messages: { 'cust-1': [{ id: 'm-1' }] }, mimeStatus: { 'm-1': 429 } });
    cursor = null;
    for (let pass = 0; pass < 20; pass += 1) cursor = (await throttled.connector.syncIncremental('tok', cursor)).nextCursor;
    expect(cursor).toContain('m-1');
  });

  it('reads no user folder while a system folder is unknown, so translated Drafts are never taken for one', async () => {
    const { connector, deltaReads } = fakeGraph({
      folders: [...SYSTEM, { id: 'cust-1', name: 'A' }],
      lookupStatus: { drafts: 429 },
    });
    await connector.syncIncremental('tok', null);
    expect(deltaReads).toEqual(['inbox-1', 'trash-1']);
  });

  it('keeps the cursor under its limit with many folders and long links, and drops links of deleted folders', async () => {
    const folders = [...SYSTEM, ...userFolders(120)];
    const { connector } = fakeGraph({ folders, tokenPadding: 900 });
    let cursor: string | null = null;
    for (let pass = 0; pass < 15; pass += 1) {
      cursor = (await connector.syncIncremental('tok', cursor)).nextCursor;
      expect(cursor!.length).toBeLessThan(32_000);
    }
    const linked = linkedFolders(cursor);
    expect(linked).toContain('inbox-1');
    expect(linked.length).toBeGreaterThan(20);

    const after = await fakeGraph({ folders: SYSTEM }).connector.syncIncremental('tok', cursor);
    expect(linkedFolders(after.nextCursor).sort()).toEqual(['inbox-1', 'trash-1']);
  });

  it('syncs 220 custom folders with ~120-char IDs and 900-char tokens without eviction or losing cursor state (#13917)', async () => {
    const applyStore = (store: Record<string, string>, updates: Record<string, string | null> | undefined) => {
      for (const [id, val] of Object.entries(updates ?? {})) {
        if (val === null) delete store[id];
        else store[id] = val;
      }
    };
    const custom: FakeFolder[] = Array.from({ length: 220 }, (_, i) => ({
      id: `AAMkAG${String(i).padStart(4, '0')}${'F'.repeat(110)}`,
      name: `Custom ${i}`,
    }));
    const deltaMessages: Record<string, FakeMessage[]> = {};
    const { connector, deltaReads, deltaUrls } = fakeGraph({
      folders: [...SYSTEM, ...custom],
      deltaMessages,
      tokenPadding: 900,
    });
    const folderDeltaLinks: Record<string, string> = {};
    let cursor: string | null = null;
    const seenCustom = new Set<string>();
    for (let pass = 0; pass < 22; pass += 1) {
      deltaReads.length = 0;
      const batch = await connector.syncIncremental('tok', cursor, { folderDeltaLinks });
      cursor = batch.nextCursor;
      applyStore(folderDeltaLinks, batch.folderDeltaLinks);
      for (const id of deltaReads.slice(2)) seenCustom.add(id);
      expect(cursor!.length).toBeLessThan(128);
      expect(cursor!).not.toContain('folderDeltaLinks');
    }
    expect(seenCustom.size).toBe(220);
    expect(Object.keys(folderDeltaLinks).length).toBe(222);
    expect(folderDeltaLinks['inbox-1']).toBeDefined();
    expect(folderDeltaLinks['trash-1']).toBeDefined();

    // Moving an older message into custom[0] on its next turn must be delivered via its saved $deltatoken
    // (never restarted with $filter=receivedDateTime ge).
    const movedId = 'm-old-moved';
    deltaMessages[custom[0]!.id] = [{ id: movedId, receivedDateTime: '2025-01-01T00:00:00Z' }];
    deltaUrls.length = 0;
    const followUp = await connector.syncIncremental('tok', cursor, { folderDeltaLinks });
    expect(followUp.upserts.map((m) => m.providerMessageId)).toEqual([movedId]);
    const custom0Url = deltaUrls.find((u) => u.includes(custom[0]!.id));
    expect(custom0Url).toContain('$deltatoken=');
    expect(custom0Url).not.toContain('$filter=');
  });

  it('migrates legacy >28K sync_cursor folderDeltaLinks into per-folder updates and trims sync_cursor (#13917)', async () => {
    const baseCustom = userFolders(30);
    const seededLinks: Record<string, string> = {
      'inbox-1': `${GRAPH}/inbox-1/messages/delta?$deltatoken=${'x'.repeat(900)}`,
      'trash-1': `${GRAPH}/trash-1/messages/delta?$deltatoken=${'x'.repeat(900)}`,
      'deleted-legacy': `${GRAPH}/deleted-legacy/messages/delta?$deltatoken=${'x'.repeat(900)}`,
    };
    for (const folder of baseCustom) {
      seededLinks[folder.id] = `${GRAPH}/${folder.id}/messages/delta?$deltatoken=${'x'.repeat(900)}`;
    }
    const legacyCursor = JSON.stringify({ folderDeltaLinks: seededLinks, customFolderOffset: 30 });
    expect(legacyCursor.length).toBeGreaterThan(28_000);

    const { connector, deltaReads } = fakeGraph({
      folders: [...SYSTEM, ...baseCustom, { id: 'user-new', name: 'New VIP' }],
      messages: { 'user-new': [{ id: 'm-new' }] },
      tokenPadding: 900,
    });
    const batch = await connector.syncIncremental('tok', legacyCursor, { folderDeltaLinks: {} });
    expect(deltaReads).toContain('user-new');
    expect(batch.upserts.map((m) => m.providerMessageId)).toEqual(['m-new']);
    expect(batch.nextCursor!.length).toBeLessThan(128);
    expect(batch.nextCursor!).not.toContain('folderDeltaLinks');
    expect(batch.folderDeltaLinks?.['inbox-1']).toBeDefined();
    expect(batch.folderDeltaLinks?.['trash-1']).toBeDefined();
    expect(batch.folderDeltaLinks?.['user-new']).toBeDefined();
    expect(batch.folderDeltaLinks?.['user-0']).toBeDefined();
    expect(batch.folderDeltaLinks?.['user-29']).toBeDefined();
    expect(batch.folderDeltaLinks).not.toHaveProperty('deleted-legacy');
  });

  it('clears stored links for deleted, refused, and oversized (>8192) folder delta links (#13917)', async () => {
    const folders: FakeFolder[] = [
      ...SYSTEM,
      { id: 'refused', name: 'Refused', deltaStatus: 400 },
      { id: 'good', name: 'Good' },
    ];
    const { connector } = fakeGraph({ folders, tokenPadding: 100 });
    const stored: Record<string, string> = {
      'inbox-1': `${GRAPH}/inbox-1/messages/delta?$deltatoken=old`,
      gone: `${GRAPH}/gone/messages/delta?$deltatoken=old`,
      refused: `${GRAPH}/refused/messages/delta?$deltatoken=old`,
      good: `${GRAPH}/good/messages/delta?$deltatoken=old`,
    };
    const batch = await connector.syncIncremental('tok', null, { folderDeltaLinks: stored });
    expect(batch.folderDeltaLinks?.['gone']).toBeNull();
    expect(batch.folderDeltaLinks?.['refused']).toBeNull();
    expect(typeof batch.folderDeltaLinks?.['good']).toBe('string');

    const oversized = fakeGraph({ folders: [...SYSTEM, { id: 'huge', name: 'Huge' }], tokenPadding: 8_300 });
    const hugeBatch = await oversized.connector.syncIncremental('tok', null, {
      folderDeltaLinks: { huge: `${GRAPH}/huge/messages/delta?$deltatoken=old` },
    });
    expect(hugeBatch.folderDeltaLinks?.['huge']).toBeNull();
  });

  it('rolls back an advanced folder delta link when pendingItems overflow MAX_CURSOR_BYTES (#13917)', async () => {
    const storedLink = `${GRAPH}/cust-1/messages/delta?$deltatoken=page0`;
    const advancedLink = `${GRAPH}/cust-1/messages/delta?$deltatoken=page1`;
    const bigItems = Array.from({ length: 180 }, (_, idx) => ({
      id: `m-${idx}-${'a'.repeat(300)}`,
      conversationId: `c-${idx}-${'b'.repeat(80)}`,
      isRead: false,
      parentFolderId: 'cust-1',
    }));
    const reply = (status: number, body: unknown) => ({
      status,
      headers: {},
      body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'),
    });
    const requestFn = async (url: string) => {
      const lookup = /\/mailFolders\/([a-z]+)\?\$select=id$/.exec(url)?.[1];
      if (lookup) {
        const hit = [...SYSTEM].find((f) => f.wellKnown === lookup);
        return hit ? reply(200, { id: hit.id }) : reply(404, {});
      }
      if (/\/me\/messages\/[^/]+\/\$value$/.test(url)) return reply(200, 'Subject: ok\r\n\r\nBody');
      if (url.includes('/cust-1/messages/delta')) {
        return reply(200, { value: bigItems, '@odata.deltaLink': advancedLink });
      }
      if (/\/mailFolders\/([^/]+)\/messages\/delta/.test(url)) {
        const id = /\/mailFolders\/([^/]+)\/messages\/delta/.exec(url)![1]!;
        return reply(200, { value: [], '@odata.deltaLink': `${GRAPH}/${id}/messages/delta?$deltatoken=ok` });
      }
      if (/\/childFolders\?/.test(url)) return reply(200, { value: [] });
      return reply(200, {
        value: [...SYSTEM, { id: 'cust-1', name: 'Cust 1' }].map((f) => ({
          id: f.id,
          displayName: f.name,
          childFolderCount: 0,
        })),
      });
    };
    const connector = new LudyMailOutlookConnector({ clientId: 'c', clientSecret: 's', requestFn: requestFn as never });
    const batch = await connector.syncIncremental('tok', null, {
      maxMessages: 1,
      folderDeltaLinks: { 'cust-1': storedLink },
    });
    expect(batch.folderDeltaLinks).not.toHaveProperty('cust-1');
  });

  it('sets foldersComplete=true only on a complete listing and preserves delta links when listing is truncated or incomplete (#13850)', async () => {
    const complete = fakeGraph({ folders: [...SYSTEM, { id: 'cust-1', name: 'Cust 1' }] });
    const okBatch = await complete.connector.syncIncremental('tok', null, {
      folderDeltaLinks: { 'cust-1': `${GRAPH}/cust-1/messages/delta?$deltatoken=ok` },
    });
    expect(okBatch.foldersComplete).toBe(true);

    // Transient failure on a well-known folder lookup -> foldersComplete must be false and unreturned links preserved.
    const lookupFailed = fakeGraph({
      folders: [...SYSTEM, { id: 'cust-1', name: 'Cust 1' }],
      lookupStatus: { archive: 503 },
    });
    const lookupBatch = await lookupFailed.connector.syncIncremental('tok', null, {
      folderDeltaLinks: { 'unseen-live': `${GRAPH}/unseen-live/messages/delta?$deltatoken=keep` },
    });
    expect(lookupBatch.foldersComplete).toBe(false);
    expect(lookupBatch.folderDeltaLinks).not.toHaveProperty('unseen-live');

    // Truncated listing (more than MAX_GRAPH_PAGES pages via @odata.nextLink) -> foldersComplete must be false and unseen link kept.
    let page = 0;
    const reply = (status: number, body: unknown) => ({
      status,
      headers: {},
      body: Buffer.from(JSON.stringify(body), 'utf8'),
    });
    const truncatedConnector = new LudyMailOutlookConnector({
      clientId: 'c',
      clientSecret: 's',
      requestFn: (async (url: string) => {
        const lookup = /\/mailFolders\/([a-z]+)\?\$select=id$/.exec(url)?.[1];
        if (lookup) return lookup === 'inbox' ? reply(200, { id: 'inbox-1' }) : reply(404, {});
        if (/\/mailFolders\/([^/]+)\/messages\/delta/.test(url)) {
          const id = /\/mailFolders\/([^/]+)\/messages\/delta/.exec(url)![1]!;
          return reply(200, { value: [], '@odata.deltaLink': `${GRAPH}/${id}/messages/delta?$deltatoken=ok` });
        }
        if (/\/childFolders\?/.test(url)) return reply(200, { value: [] });
        page += 1;
        return reply(200, {
          value: page === 1 ? [{ id: 'inbox-1', displayName: 'Inbox', childFolderCount: 0 }] : [{ id: `f-${page}`, displayName: `Folder ${page}`, childFolderCount: 0 }],
          '@odata.nextLink': `${GRAPH}?$skip=${page}`,
        });
      }) as never,
    });
    const truncatedBatch = await truncatedConnector.syncIncremental('tok', null, {
      folderDeltaLinks: { 'live-beyond-cap': `${GRAPH}/live-beyond-cap/messages/delta?$deltatoken=keep` },
    });
    expect(truncatedBatch.foldersComplete).toBe(false);
    expect(truncatedBatch.folderDeltaLinks).not.toHaveProperty('live-beyond-cap');

    // Empty folder listing (no inbox) -> never report complete.
    const empty = fakeGraph({ folders: [] });
    const emptyBatch = await empty.connector.syncIncremental('tok', null, {
      folderDeltaLinks: { 'cust-1': `${GRAPH}/cust-1/messages/delta?$deltatoken=keep` },
    });
    expect(emptyBatch.foldersComplete).toBe(false);
    expect(emptyBatch.folderDeltaLinks).not.toHaveProperty('cust-1');

    // A custom folder moved under Deleted Items (trash-1) must be reported in skippedProviderFolderIds so worker pruning removes it (#13850).
    const underTrash = fakeGraph({
      folders: [...SYSTEM, { id: 'deleted-sub', name: 'OldFolder', parent: 'trash-1' }, { id: 'live-sub', name: 'Live' }],
    });
    const underTrashBatch = await underTrash.connector.syncIncremental('tok', null, { folderDeltaLinks: {} });
    expect(underTrashBatch.foldersComplete).toBe(true);
    expect(underTrashBatch.skippedProviderFolderIds).toContain('deleted-sub');
    expect(underTrashBatch.skippedProviderFolderIds).not.toContain('live-sub');

    // Early pendingItems drain pass must still report skippedProviderFolderIds so skipped folders are not re-created (#13850).
    const drainCursor = JSON.stringify({
      pendingItems: [
        {
          id: 'p-1',
          conversationId: 'c-1',
          providerFolderId: 'inbox-1',
          isRead: false,
          isFlagged: false,
          receivedDateTime: null,
          direction: 'inbound',
        },
      ],
    });
    const drainBatch = await underTrash.connector.syncIncremental('tok', drainCursor, { folderDeltaLinks: {} });
    expect(drainBatch.skippedProviderFolderIds).toContain('deleted-sub');
    expect(drainBatch.skippedProviderFolderIds).not.toContain('live-sub');
  });
});
