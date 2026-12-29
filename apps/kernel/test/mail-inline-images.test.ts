// SPDX-License-Identifier: AGPL-3.0-only
// Pictures an email embeds by Content-ID, shown in the mail preview (#13671).
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXTRACT_LIMITS, mailInlineImageType } from '@ludy/extract-contract';
import { MAIL_INLINE_PICTURE_TYPES, type MailPreviewPart } from '@ludy/kernel-contract';
import { mailKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { embedMailInlineImages } from '../src/mail-inline-images.ts';

const ORG = randomUUID();
const PNG = Buffer.from('89504e470d0a1a0a00', 'hex');
const JPEG = Buffer.from('ffd8ffe000', 'hex');
const MiB = 1024 * 1024;
// A PNG of this many bytes; `mark` keeps two of one size apart.
const sized = (bytes: number, mark = 0) => Buffer.concat([PNG, Buffer.alloc(bytes - PNG.byteLength, mark)]);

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
    expect(await f.embed(html, [f.add('shot@1@x.test', JPEG, { contentType: 'image/JPG' })])).toBe(
      `<p>a</p><img src="${dataUri(JPEG, 'image/jpeg')}" alt="logo" width="20" />`,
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
    const good = PNG;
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
    const big = sized(EXTRACT_LIMITS.maxMailInlineImageBytes);
    const out = await f.embed('<img src="cid:big@x.test" />'.repeat(500), [f.add('big@x.test', big), f.add('small@x.test')]);
    expect(out.split('data:image/png;base64,')).toHaveLength(3);
    expect(out.split('cid:big@x.test')).toHaveLength(499);
    expect(f.reads).toHaveLength(1);
  });

  it('shows every inline picture before a repeat or a listed file takes the room', async () => {
    const f = fixture();
    const shown = (html: string) => Array.from(html.matchAll(/alt="(\w)"/g), (m) => m[1]).filter((id) => !html.includes(`cid:${id}@x.test`));
    const img = (id: string) => `<img src="cid:${id}@x.test" alt="${id}" />`;
    const a = f.add('a@x.test', sized(4 * MiB, 1));
    const b = f.add('b@x.test', sized(2 * MiB, 2));
    expect(shown(await f.embed([img('a'), img('a'), img('a'), img('b')].join(''), [a, b]))).toContain('b');

    // Inline parts come first in `parts`; the HTML names the listed one first.
    const [x, y, z] = ['x', 'y', 'z'].map((id, i) => f.add(`${id}@x.test`, sized(5 * MiB, i + 3)));
    expect(shown(await f.embed([img('z'), img('x'), img('y')].join(''), [x!, y!, z!]))).toEqual(['x', 'y']);
  });

  it('does not embed bytes that are not the picture they claim to be', async () => {
    const f = fixture();
    const html = '<img src="cid:a@x.test" />';
    expect(await f.embed(html, [f.add('a@x.test', Buffer.from('<svg/>'))])).toBe(html);
  });

  it('keeps the two lists of picture types the same', () => {
    for (const type of MAIL_INLINE_PICTURE_TYPES) expect(mailInlineImageType(type)).not.toBeNull();
    for (const type of ['image/svg+xml', 'image/heic', 'application/pdf']) expect(mailInlineImageType(type)).toBeNull();
    expect(MAIL_INLINE_PICTURE_TYPES).toHaveLength(6);
  });
});
