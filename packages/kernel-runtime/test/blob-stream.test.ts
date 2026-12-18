// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  BlobTooLargeError,
  LocalDiskStore,
  S3BlobStore,
  fileKey,
  openVerified,
  sha256Hex,
  verifyBlobStream,
  type S3Sender,
} from '../src/index.ts';

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const piece of chunks) parts.push(piece);
  return Buffer.concat(parts);
}

describe('BlobStore streaming reads and openVerified (#414)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeLocal() {
    const dir = await mkdtemp(join(tmpdir(), 'ludy-blob-stream-'));
    dirs.push(dir);
    return { dir, store: new LocalDiskStore(dir) };
  }

  it('streams multi-chunk blobs via LocalDiskStore.open and openVerified without buffering whole in put/get', async () => {
    const { store } = await makeLocal();
    const orgId = randomUUID();
    const payload = randomBytes(200_000);
    const write = await store.beginStagedWrite(`org/${orgId}`);
    for (let at = 0; at < payload.length; at += 32_768) {
      await write.write(payload.subarray(at, Math.min(payload.length, at + 32_768)));
    }
    const stored = await write.commit(({ sha256 }) => fileKey(orgId, sha256), 'video/mp4');
    expect(stored.size).toBe(payload.length);
    expect(stored.sha256).toBe(sha256Hex(payload));

    const ref = { key: stored.key, generation: stored.generation, sha256: stored.sha256 };
    expect(await verifyBlobStream(store, ref)).toEqual({ size: payload.length });

    const opened = await openVerified(store, ref);
    expect(opened.size).toBe(payload.length);
    const out = await collect(opened.chunks);
    expect(out.equals(payload)).toBe(true);
  });

  it('fails closed on tampered local blobs before yielding a single byte', async () => {
    const { dir, store } = await makeLocal();
    const orgId = randomUUID();
    const payload = randomBytes(150_000);
    const sha = sha256Hex(payload);
    const key = fileKey(orgId, sha);
    const generation = await store.put(key, payload, 'video/mp4');

    // Overwrite file on disk behind the store's back.
    await writeFile(join(dir, key), randomBytes(150_000));
    const ref = { key, generation, sha256: sha };

    await expect(verifyBlobStream(store, ref)).rejects.toBeInstanceOf(BlobIntegrityError);
    await expect(openVerified(store, ref)).rejects.toBeInstanceOf(BlobIntegrityError);
  });

  it('enforces maxBytes cap and maps missing keys to BlobNotFoundError on LocalDiskStore.open', async () => {
    const { store } = await makeLocal();
    const orgId = randomUUID();
    const payload = randomBytes(70_000);
    const sha = sha256Hex(payload);
    const key = fileKey(orgId, sha);
    const generation = await store.put(key, payload, 'video/mp4');

    await expect(openVerified(store, { key, generation, sha256: sha }, 69_999)).rejects.toBeInstanceOf(BlobTooLargeError);
    await expect(store.open(fileKey(orgId, '0'.repeat(64)))).rejects.toBeInstanceOf(BlobNotFoundError);
  });

  it('cleans up temporary files immediately when a staged write is aborted', async () => {
    const { dir, store } = await makeLocal();
    const orgId = randomUUID();
    const write = await store.beginStagedWrite(`org/${orgId}`);
    await write.write(randomBytes(80_000));
    await write.abort();
    const files = await readdir(join(dir, 'org', orgId));
    expect(files).toEqual([]);
  });

  it('streams objects via S3BlobStore.open and enforces ContentLength and streaming maxBytes caps', async () => {
    const orgId = randomUUID();
    const payload = randomBytes(130_000);
    const sha = sha256Hex(payload);
    const key = fileKey(orgId, sha);

    const makeBody = (bytes: Uint8Array, pieceSize: number) => ({
      transformToWebStream: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (let at = 0; at < bytes.byteLength; at += pieceSize) {
              controller.enqueue(bytes.subarray(at, Math.min(bytes.byteLength, at + pieceSize)));
            }
            controller.close();
          },
        }),
      transformToByteArray: async () => bytes,
    });

    const client = {
      send: async () => ({ Body: makeBody(payload, 32_768), ContentLength: payload.byteLength, VersionId: 'v1' }),
    } as unknown as S3Sender;

    const store = new S3BlobStore(client, 'test-bucket', { versioning: 'required' });
    const ref = { key, generation: 's3:v1', sha256: sha };
    const opened = await openVerified(store, ref, payload.byteLength);
    expect(opened.size).toBe(payload.byteLength);
    expect((await collect(opened.chunks)).equals(payload)).toBe(true);

    // Declared ContentLength above maxBytes fails immediately before streaming.
    await expect(store.open(key, 's3:v1', payload.byteLength - 1)).rejects.toBeInstanceOf(BlobTooLargeError);

    // Undeclared ContentLength that exceeds maxBytes mid-stream fails during iteration.
    const undeclaredClient = {
      send: async () => ({ Body: makeBody(payload, 32_768), VersionId: 'v1' }),
    } as unknown as S3Sender;
    const undeclaredStore = new S3BlobStore(undeclaredClient, 'test-bucket', { versioning: 'required' });
    const stream = await undeclaredStore.open(key, 's3:v1', 50_000);
    await expect(collect(stream.chunks)).rejects.toBeInstanceOf(BlobTooLargeError);
  });

  it('closes S3 streams and defers second openVerified read when closed before iterating (no socket/FD leak)', async () => {
    const orgId = randomUUID();
    const payload = randomBytes(16_384);
    const sha = sha256Hex(payload);
    const key = fileKey(orgId, sha);

    let opens = 0;
    let cancels = 0;
    const client = {
      send: async () => {
        opens += 1;
        return {
          ContentLength: payload.byteLength,
          VersionId: 'v1',
          Body: {
            transformToWebStream: () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(payload);
                  controller.close();
                },
                cancel() {
                  cancels += 1;
                },
              }),
            transformToByteArray: async () => payload,
          },
        };
      },
    } as unknown as S3Sender;

    const store = new S3BlobStore(client, 'test-bucket', { versioning: 'required' });
    // Direct store.open() closed via return() before first next() must cancel the underlying Web stream.
    const raw = await store.open(key, 's3:v1');
    const it = raw.chunks[Symbol.asyncIterator]();
    await it.return?.();
    expect(cancels).toBe(1);

    // openVerified() closed before iterating must NOT open a second S3 GetObject stream at all.
    opens = 0;
    const verified = await openVerified(store, { key, generation: 's3:v1', sha256: sha });
    expect(opens).toBe(1);
    await verified.close();
    expect(opens).toBe(1);
  });
});
