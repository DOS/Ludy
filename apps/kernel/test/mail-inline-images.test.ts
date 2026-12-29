// SPDX-License-Identifier: AGPL-3.0-only
// Pictures an email embeds by Content-ID, shown in the mail preview (#13671).
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import type { MailPreviewPart } from '@ludy/kernel-contract';
import { mailKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { embedMailInlineImages } from '../src/mail-inline-images.ts';

const ORG = randomUUID();
const PNG = Buffer.from('89504e470d0a1a0a00', 'hex');

function fixture() {
  const blobs = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const store = {
    async get(key: string) {
      reads.push(key);
      const bytes = blobs.get(key);
      if (!bytes) throw new Error('missing');
      return bytes;
    },
  } as unknown as BlobStore;
  const add = (contentId: string, bytes: Buffer = PNG, over: Partial<MailPreviewPart> = {}): MailPreviewPart => {
    const sha256 = sha256Hex(bytes);
    const storageKey = mailKey(ORG, sha256);
    blobs.set(storageKey, bytes);
    return { contentId, contentType: 'image/png', sizeBytes: bytes.byteLength, sha256, storageKey, ...over };
  };
  return { blobs, reads, add, embed: (html: string, parts: MailPreviewPart[]) => embedMailInlineImages(html, parts, { orgId: ORG, store }) };
}

const dataUri = (bytes: Buffer, type = 'image/png') => `data:${type};base64,${bytes.toString('base64')}`;

describe('embedMailInlineImages', () => {
  afterEach(() => vi.restoreAllMocks());

  it('embeds a named picture, ignoring case and percent-encoding, and keeps the other attributes', async () => {
    const f = fixture();
    const html = '<p>a</p><img src="cid:Shot%401@X.test" alt="logo" width="20" />';
    expect(await f.embed(html, [f.add('shot@1@x.test', PNG, { contentType: 'image/JPG' })])).toBe(
      `<p>a</p><img src="${dataUri(PNG, 'image/jpeg')}" alt="logo" width="20" />`,
    );
  });

  it('leaves text that only looks like a picture, and reads nothing for it', async () => {
    const f = fixture();
    const html = '<p>&lt;img src="cid:a@x.test"&gt; src="cid:a@x.test"</p>';
    expect(await f.embed(html, [f.add('a@x.test')])).toBe(html);
    expect(f.reads).toEqual([]);
  });

  it('never embeds SVG or a document, a file of another org, or one over the size cap', async () => {
    const f = fixture();
    const html = '<img src="cid:a@x.test" /><img src="cid:b@x.test" /><img src="cid:c@x.test" /><img src="cid:d@x.test" />';
    const parts = [
      f.add('a@x.test', PNG, { contentType: 'image/svg+xml' }),
      f.add('b@x.test', PNG, { contentType: 'application/pdf' }),
      f.add('c@x.test', PNG, { storageKey: mailKey(randomUUID(), sha256Hex(PNG)) }),
      f.add('d@x.test', PNG, { sizeBytes: EXTRACT_LIMITS.maxMailInlineImageBytes + 1 }),
    ];
    expect(await f.embed(html, parts)).toBe(html);
    expect(f.reads).toEqual([]);
  });

  it('keeps the rest of the email when a picture is missing or its bytes changed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture();
    const good = Buffer.from('good');
    const parts = [f.add('gone@x.test', Buffer.from('gone')), f.add('changed@x.test', Buffer.from('changed')), f.add('good@x.test', good)];
    f.blobs.delete(parts[0]!.storageKey);
    f.blobs.set(parts[1]!.storageKey, Buffer.from('CHANGED'));
    expect(await f.embed('<img src="cid:gone@x.test" /><img src="cid:changed@x.test" /><img src="cid:good@x.test" />', parts)).toBe(
      `<img src="cid:gone@x.test" /><img src="cid:changed@x.test" /><img src="${dataUri(good)}" />`,
    );
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('x.test');
  });

  it('caps the bytes of one preview by use, so a repeated picture cannot make it any size', async () => {
    const f = fixture();
    const big = Buffer.alloc(EXTRACT_LIMITS.maxMailInlineImageBytes, 1);
    const out = await f.embed('<img src="cid:big@x.test" />'.repeat(500), [f.add('big@x.test', big), f.add('small@x.test')]);
    expect(out.split('data:image/png;base64,')).toHaveLength(3);
    expect(out.split('cid:big@x.test')).toHaveLength(499);
    expect(f.reads).toHaveLength(1);
  });
});
