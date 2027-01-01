// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pre-#13671 unused-CID inline raster attachment reclassification (#14231).
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  BlobTooLargeError,
  DomainError,
  mailKey,
  sha256Hex,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import type { Db } from '@ludy/db';
import {
  MAIL_INLINE_RECLASSIFY_BATCH_LIMIT,
  findUnusedInlineAttachmentIds,
  parseOrgMailHtmlKey,
  reclassifyUnusedMailInlineImages,
  type MailInlineReclassifyState,
} from '../src/mail-inline-reclassify.ts';

const ORG = randomUUID();
const MAILBOX = randomUUID();

function makeRow(over: {
  messageId?: string;
  orgId?: string;
  mailboxId?: string;
  sanitizedHtmlKey?: string | null;
  candidates?: Array<{ id: string; contentId: string }>;
}) {
  return {
    org_id: over.orgId ?? ORG,
    mailbox_id: over.mailboxId ?? MAILBOX,
    message_id: over.messageId ?? randomUUID(),
    sanitized_html_key: over.sanitizedHtmlKey === undefined ? null : over.sanitizedHtmlKey,
    candidates: over.candidates ?? [{ id: randomUUID(), contentId: 'img@x.test' }],
  };
}

function makeFakeDb(rows: Array<ReturnType<typeof makeRow>>) {
  return {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => ({
        query: node,
        sql: JSON.stringify(node),
        parameters: [],
      }),
      executeQuery: async (compiled: { sql: string }) => ({
        rows: compiled.sql.includes('inline_images_reclassify_due') ? rows : [],
      }),
    }),
  } as unknown as Db;
}

describe('parseOrgMailHtmlKey', () => {
  const sha = 'a'.repeat(64);

  it('accepts a valid org-scoped mail key and rejects foreign or malformed keys', () => {
    expect(parseOrgMailHtmlKey(ORG, mailKey(ORG, sha))).toEqual({
      key: mailKey(ORG, sha),
      sha256: sha,
    });
    const upperKey = `mail/${ORG.toUpperCase()}/${sha.toUpperCase()}`;
    expect(parseOrgMailHtmlKey(ORG, upperKey)).toEqual({
      key: upperKey,
      sha256: sha,
    });

    expect(parseOrgMailHtmlKey(ORG, mailKey(randomUUID(), sha))).toBeNull();
    expect(parseOrgMailHtmlKey(ORG, `mail/${ORG}/short`)).toBeNull();
    expect(parseOrgMailHtmlKey(ORG, `mail/${ORG}/${sha}/extra`)).toBeNull();
    expect(parseOrgMailHtmlKey(ORG, `mail/${ORG}/../${sha}`)).toBeNull();
  });
});

describe('findUnusedInlineAttachmentIds', () => {
  const a = randomUUID();
  const b = randomUUID();
  const c = randomUUID();

  it('keeps referenced CIDs (case-insensitive and percent-encoded) and returns unused ones', () => {
    const html = '<p>Hi</p><img src="cid:Logo%40X.Test" alt="logo" /><p>&lt;img src="cid:fake@x.test"&gt;</p>';
    expect(
      findUnusedInlineAttachmentIds(html, [
        { id: a, contentId: 'logo@x.test' },
        { id: b, contentId: 'unused@x.test' },
        { id: c, contentId: 'fake@x.test' },
      ]),
    ).toEqual([b, c]);
  });

  it('treats blank or whitespace Content-IDs as unused', () => {
    const html = '<img src="cid:ok@x.test" />';
    expect(
      findUnusedInlineAttachmentIds(html, [
        { id: a, contentId: '   ' },
        { id: b, contentId: 'ok@x.test' },
      ]),
    ).toEqual([a]);
  });

  it('keeps only the first referenced attachment per CID and returns duplicate CIDs as unused', () => {
    const html = '<img src="cid:dup@x.test" />';
    expect(
      findUnusedInlineAttachmentIds(html, [
        { id: a, contentId: 'dup@x.test' },
        { id: b, contentId: 'DUP@X.TEST' },
        { id: c, contentId: 'other@x.test' },
      ]),
    ).toEqual([b, c]);
  });

  it('reclassifies referenced CIDs that exceed preview byte caps or are zero bytes', () => {
    const d = randomUUID();
    const html = '<img src="cid:empty@x.test" /><img src="cid:huge@x.test" /><img src="cid:a@x.test" /><img src="cid:b@x.test" /><img src="cid:c@x.test" />';
    const fiveMiB = EXTRACT_LIMITS.maxMailInlineImageBytes;
    expect(
      findUnusedInlineAttachmentIds(html, [
        { id: a, contentId: 'empty@x.test', sizeBytes: 0 },
        { id: b, contentId: 'huge@x.test', sizeBytes: fiveMiB + 1 },
        { id: c, contentId: 'a@x.test', sizeBytes: fiveMiB },
        { id: d, contentId: 'b@x.test', sizeBytes: fiveMiB },
        { id: 'overflow-id', contentId: 'c@x.test', sizeBytes: fiveMiB },
      ]),
    ).toEqual([a, b, 'overflow-id']);
  });

  it('returns all candidates when sanitizedHtml is null', () => {
    expect(
      findUnusedInlineAttachmentIds(null, [
        { id: a, contentId: 'a@x.test' },
        { id: b, contentId: 'b@x.test' },
      ]),
    ).toEqual([a, b]);
  });
});

describe('reclassifyUnusedMailInlineImages', () => {
  afterEach(() => vi.restoreAllMocks());

  it('flips only unused inline CIDs and leaves referenced CIDs alone', async () => {
    const usedId = randomUUID();
    const unusedId = randomUUID();
    const html = Buffer.from('<p><img src="cid:used@x.test" /></p>', 'utf8');
    const htmlKey = mailKey(ORG, sha256Hex(html));
    const store = { get: vi.fn(async () => html) } as unknown as BlobStore;
    const execute = vi.fn(async () => ({ updatedCount: 1, threadId: randomUUID() }));
    const runtime = { execute } as unknown as Pick<Runtime, 'execute'>;
    const row = makeRow({
      sanitizedHtmlKey: htmlKey,
      candidates: [
        { id: usedId, contentId: 'used@x.test' },
        { id: unusedId, contentId: 'unused@x.test' },
      ],
    });
    const state: MailInlineReclassifyState = { afterMessageId: null, pausedUntil: 0, failures: new Map() };

    const out = await reclassifyUnusedMailInlineImages({ runtime, workerDb: makeFakeDb([row]), store }, state);
    expect(out).toEqual({ reclassified: 1, messages: 1, skipped: 0 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      'mail.attachment.reclassify_inline',
      {
        mailboxId: MAILBOX,
        messageId: row.message_id,
        expectedSanitizedHtmlKey: htmlKey,
        attachmentIds: [unusedId],
      },
      expect.objectContaining({ orgId: ORG }),
    );
    expect(state.afterMessageId).toBeNull();
    expect(state.pausedUntil).toBeGreaterThan(Date.now());
  });

  it('skips invalid keys, missing/corrupt/oversized/invalid-UTF8 blobs without flipping and advances cursor', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sha = 'b'.repeat(64);
    const goodBytes = Buffer.from('<p>no images here</p>', 'utf8');
    const goodKey = mailKey(ORG, sha256Hex(goodBytes));

    const badOrgRow = makeRow({ sanitizedHtmlKey: mailKey(randomUUID(), sha) });
    const missingRow = makeRow({ sanitizedHtmlKey: mailKey(ORG, sha) });
    const corruptRow = makeRow({ sanitizedHtmlKey: mailKey(ORG, 'c'.repeat(64)) });
    const tooLargeRow = makeRow({ sanitizedHtmlKey: mailKey(ORG, 'd'.repeat(64)) });
    const invalidUtf8Row = makeRow({ sanitizedHtmlKey: mailKey(ORG, sha256Hex(Buffer.from([0xff, 0xfe]))) });
    const goodRow = makeRow({ sanitizedHtmlKey: goodKey });

    const filler = Array.from({ length: MAIL_INLINE_RECLASSIFY_BATCH_LIMIT - 6 }, () =>
      makeRow({ sanitizedHtmlKey: goodKey, candidates: [{ id: randomUUID(), contentId: 'unused@x.test' }] }),
    );
    const allRows = [badOrgRow, missingRow, corruptRow, tooLargeRow, invalidUtf8Row, goodRow, ...filler];

    const store = {
      get: vi.fn(async (key: string) => {
        if (key === missingRow.sanitized_html_key) throw new BlobNotFoundError(key);
        if (key === corruptRow.sanitized_html_key) {
          throw new BlobIntegrityError({ key, generation: null, sha256: 'c'.repeat(64) });
        }
        if (key === tooLargeRow.sanitized_html_key) throw new BlobTooLargeError(key, 2_097_152);
        if (key === invalidUtf8Row.sanitized_html_key) return Buffer.from([0xff, 0xfe]);
        return goodBytes;
      }),
    } as unknown as BlobStore;
    const execute = vi.fn(async () => ({ updatedCount: 1, threadId: randomUUID() }));
    const runtime = { execute } as unknown as Pick<Runtime, 'execute'>;
    const state: MailInlineReclassifyState = { afterMessageId: null, pausedUntil: 0, failures: new Map() };

    const out = await reclassifyUnusedMailInlineImages({ runtime, workerDb: makeFakeDb(allRows), store }, state);
    expect(out.skipped).toBe(5);
    expect(out.messages).toBe(MAIL_INLINE_RECLASSIFY_BATCH_LIMIT - 5);
    expect(state.afterMessageId).toBe(allRows.at(-1)!.message_id);
    expect(state.pausedUntil).toBe(0);
    expect(warn).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('x.test');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('<p>');
  });

  it('reclassifies plain-text-only messages when sanitizedHtmlKey is null', async () => {
    const id = randomUUID();
    const row = makeRow({ sanitizedHtmlKey: null, candidates: [{ id, contentId: 'orphan@x.test' }] });
    const store = { get: vi.fn() } as unknown as BlobStore;
    const execute = vi.fn(async () => ({ updatedCount: 1, threadId: randomUUID() }));
    const runtime = { execute } as unknown as Pick<Runtime, 'execute'>;
    const state: MailInlineReclassifyState = { afterMessageId: null, pausedUntil: 0, failures: new Map() };

    const out = await reclassifyUnusedMailInlineImages({ runtime, workerDb: makeFakeDb([row]), store }, state);
    expect(out).toEqual({ reclassified: 1, messages: 1, skipped: 0 });
    expect(store.get).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      'mail.attachment.reclassify_inline',
      {
        mailboxId: MAILBOX,
        messageId: row.message_id,
        expectedSanitizedHtmlKey: null,
        attachmentIds: [id],
      },
      expect.objectContaining({ orgId: ORG }),
    );
  });

  it('retries transient errors up to 3 attempts then advances cursor for the round', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const key = mailKey(ORG, 'e'.repeat(64));
    const row = makeRow({ sanitizedHtmlKey: key });
    const store = { get: vi.fn(async () => { throw new Error('network reset'); }) } as unknown as BlobStore;
    const runtime = { execute: vi.fn() } as unknown as Pick<Runtime, 'execute'>;
    const state: MailInlineReclassifyState = { afterMessageId: null, pausedUntil: 0, failures: new Map() };

    await reclassifyUnusedMailInlineImages({ runtime, workerDb: makeFakeDb([row]), store }, state);
    expect(state.pausedUntil).toBe(0);
    await reclassifyUnusedMailInlineImages({ runtime, workerDb: makeFakeDb([row]), store }, state);
    expect(state.pausedUntil).toBe(0);
    await reclassifyUnusedMailInlineImages({ runtime, workerDb: makeFakeDb([row]), store }, state);
    expect(state.pausedUntil).toBeGreaterThan(Date.now());
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('retries transient TypeError (e.g. fetch failed) instead of treating it as permanent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const key = mailKey(ORG, 'f'.repeat(64));
    const row = makeRow({ sanitizedHtmlKey: key });
    const store = {
      get: vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    } as unknown as BlobStore;
    const runtime = { execute: vi.fn() } as unknown as Pick<Runtime, 'execute'>;
    const state: MailInlineReclassifyState = { afterMessageId: null, pausedUntil: 0, failures: new Map() };

    await reclassifyUnusedMailInlineImages({ runtime, workerDb: makeFakeDb([row]), store }, state);
    expect(state.pausedUntil).toBe(0);
    await reclassifyUnusedMailInlineImages({ runtime, workerDb: makeFakeDb([row]), store }, state);
    expect(state.pausedUntil).toBe(0);
    await reclassifyUnusedMailInlineImages({ runtime, workerDb: makeFakeDb([row]), store }, state);
    expect(state.pausedUntil).toBeGreaterThan(Date.now());
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('treats MODULE_OFF as skipped and advances cursor without retrying', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const row = makeRow({ sanitizedHtmlKey: null });
    const store = { get: vi.fn() } as unknown as BlobStore;
    const runtime = {
      execute: vi.fn(async () => {
        throw new DomainError('MODULE_OFF', 403, 'Mail off');
      }),
    } as unknown as Pick<Runtime, 'execute'>;
    const state: MailInlineReclassifyState = { afterMessageId: null, pausedUntil: 0, failures: new Map() };

    const out = await reclassifyUnusedMailInlineImages({ runtime, workerDb: makeFakeDb([row]), store }, state);
    expect(out).toEqual({ reclassified: 0, messages: 0, skipped: 1 });
    expect(state.pausedUntil).toBeGreaterThan(Date.now());
  });
});
