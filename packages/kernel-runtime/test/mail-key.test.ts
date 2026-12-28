// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mail/<org_id>/<sha256> BlobStore prefix isolation (#13414).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LocalDiskStore,
  assertStorageKey,
  isContentAddressedKey,
  isListedKey,
  mailKey,
  readVerified,
  sha256Hex,
} from '../src/storage.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';

describe('mailKey BlobStore prefix', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('builds content-addressed keys under mail/<org_id>/<sha256> and supports LocalDiskStore put/read/list/stagedWrite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ludy-mail-key-'));
    dirs.push(dir);
    const store = new LocalDiskStore(dir);
    const payload = new TextEncoder().encode('<p>Sanitized mail body</p>');
    const digest = sha256Hex(payload);
    const key = mailKey(ORG_ID, digest);

    expect(key).toBe(`mail/${ORG_ID}/${digest}`);
    expect(() => assertStorageKey(key)).not.toThrow();
    expect(isContentAddressedKey(key)).toBe(true);
    expect(isListedKey('mail/', key)).toBe(true);
    expect(isListedKey('org/', key)).toBe(false);

    const generation = await store.put(key, payload, 'text/html; charset=utf-8');
    const verified = await readVerified(store, { key, generation, sha256: digest });
    expect(Buffer.from(verified).toString('utf8')).toBe('<p>Sanitized mail body</p>');

    const listed = await store.list('mail/', null, 10);
    expect(listed.blobs.map((b) => b.key)).toEqual([key]);

    const staged = await store.beginStagedWrite(`mail/${ORG_ID}`);
    const attBytes = new TextEncoder().encode('attachment-bytes');
    await staged.write(attBytes);
    const stored = await staged.commit(({ sha256 }) => mailKey(ORG_ID, sha256), 'application/octet-stream');
    expect(stored.key).toBe(mailKey(ORG_ID, sha256Hex(attBytes)));
    expect(stored.created).toBe(true);
  });
});
