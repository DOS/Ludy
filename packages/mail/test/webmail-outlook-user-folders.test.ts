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
  lookupStatus?: Record<string, number>;
  mimeStatus?: Record<string, number>;
  tokenPadding?: number;
}) {
  const deltaReads: string[] = [];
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
      const id = delta[1]!;
      deltaReads.push(id);
      const status = opts.folders.find((f) => f.id === id)?.deltaStatus;
      if (status) return reply(status, {});
      const value = delta[2]!.startsWith('$deltatoken=')
        ? []
        : (opts.messages?.[id] ?? []).map((m) => ({ conversationId: `c-${m.id}`, isRead: false, parentFolderId: id, ...m }));
      return reply(200, {
        value,
        '@odata.deltaLink': `${GRAPH}/${id}/messages/delta?$deltatoken=${'x'.repeat(opts.tokenPadding ?? 1)}`,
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
  return { deltaReads, connector: new LudyMailOutlookConnector({ clientId: 'c', clientSecret: 's', requestFn: requestFn as never }) };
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
});
