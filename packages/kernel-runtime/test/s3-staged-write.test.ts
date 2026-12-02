// SPDX-License-Identifier: AGPL-3.0-only
// S3BlobStore.beginStagedWrite and direct.openStaged against a fake client (#2780): the multipart upload to a staging key, the
// copy to the content address, the integrity checks and the cleanup. The MinIO integration suite runs the same against a server.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { BlobConflictError, BlobNotFoundError, BlobTooLargeError, S3BlobStore, conversationKey, fileKey, newConversationBlobId, newStagingKey, sha256Hex, tmpKey, type S3Sender } from '../src/index.ts';

type Cmd =
  | CreateMultipartUploadCommand
  | UploadPartCommand
  | CompleteMultipartUploadCommand
  | AbortMultipartUploadCommand
  | CopyObjectCommand
  | HeadObjectCommand
  | GetObjectCommand
  | DeleteObjectCommand;

const s3Error = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
const PART = 8 * 1024 * 1024;

// An S3 that keeps objects and multipart uploads in memory, and records every command.
function fakeS3(
  options: {
    versionId?: string;
    shortBy?: number;
    shortAfterCopy?: boolean;
    lastModified?: Date;
    copyVersionId?: string;
    store?: ConstructorParameters<typeof S3BlobStore>[2];
    omitPartChecksum?: boolean;
    omitCopyChecksum?: boolean;
    copyChecksum?: string;
    copyChecksumType?: 'COMPOSITE' | 'FULL_OBJECT';
    abortError?: Error;
    stagingEtag?: string;
    stagingVersionId?: string;
    copiedVersionId?: string;
    postCopyHeadError?: Error;
    postCopyLandedLength?: number;
    tamperCopyBytes?: Buffer;
    concurrentOverwrite?: { versionId: string; bytes: Buffer };
    getError?: Error;
    getStream?: { chunkBytes: number; delayMs: number; stallAfterBytes?: number };
  } = {},
) {
  const objects = new Map<string, { bytes: Buffer; versionId: string; etag: string }>();
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer>; aborted: boolean; algorithm: string | undefined }>();
  const sent: string[] = [];
  const creates: unknown[] = [];
  const partInputs: Array<{ ChecksumSHA256?: string | undefined }> = [];
  const completeInputs: unknown[] = [];
  const copies: unknown[] = [];
  const heads: unknown[] = [];
  const gets: unknown[] = [];
  const deletes: string[] = [];
  const client = {
    send: async (command: Cmd) => {
      sent.push(command.constructor.name);
      if (command instanceof CreateMultipartUploadCommand) {
        creates.push(command.input);
        const id = randomUUID();
        uploads.set(id, { key: command.input.Key!, parts: new Map(), aborted: false, algorithm: command.input.ChecksumAlgorithm });
        return { UploadId: id };
      }
      if (command instanceof UploadPartCommand) {
        partInputs.push(command.input);
        const upload = uploads.get(command.input.UploadId!)!;
        // As S3 and Google's XML API do: a part checksum header on an upload created without a checksum algorithm is refused (Google takes only MD5 or CRC32C per part, #5870).
        if (!upload.algorithm && command.input.ChecksumSHA256 !== undefined) throw s3Error('InvalidRequest', 400);
        const body = Buffer.from(command.input.Body as Uint8Array);
        upload.parts.set(command.input.PartNumber!, body);
        return {
          ETag: `"${command.input.PartNumber}"`,
          ...(options.omitPartChecksum ? {} : { ChecksumSHA256: createHash('sha256').update(body).digest('base64') }),
        };
      }
      if (command instanceof CompleteMultipartUploadCommand) {
        completeInputs.push(command.input);
        const upload = uploads.get(command.input.UploadId!)!;
        // The complete body of an upload created without an algorithm lists PartNumber and ETag only (Google's documented schema).
        if (!upload.algorithm && (command.input.MultipartUpload?.Parts ?? []).some((part) => part.ChecksumSHA256 !== undefined)) throw s3Error('MalformedXML', 400);
        const ordered = [...upload.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
        const whole = Buffer.concat(ordered);
        const bytes = options.shortBy ? whole.subarray(0, whole.length - options.shortBy) : whole;
        const versionId = options.stagingVersionId ?? options.versionId ?? 'v-stage';
        const etag = options.stagingEtag ?? '"stage-etag"';
        objects.set(upload.key, { bytes, versionId, etag });
        return { VersionId: versionId, ETag: etag };
      }
      if (command instanceof AbortMultipartUploadCommand) {
        if (options.abortError) throw options.abortError;
        uploads.get(command.input.UploadId!)!.aborted = true;
        return {};
      }
      if (command instanceof HeadObjectCommand) {
        heads.push(command.input);
        const key = command.input.Key!;
        if (!key.startsWith('staging/') && options.postCopyHeadError && copies.length > 0) {
          throw options.postCopyHeadError;
        }
        const entry = objects.get(key);
        if (!entry) throw s3Error('NotFound', 404);
        if (!key.startsWith('staging/') && options.concurrentOverwrite && command.input.VersionId !== entry.versionId) {
          return {
            ContentLength: options.concurrentOverwrite.bytes.length,
            VersionId: options.concurrentOverwrite.versionId,
            ETag: '"overwritten"',
          };
        }
        const shorted = options.shortAfterCopy && copies.length > 0 && key.startsWith('org/');
        const length = !key.startsWith('staging/') && options.postCopyLandedLength !== undefined && copies.length > 0
          ? options.postCopyLandedLength
          : shorted
            ? entry.bytes.length - 1
            : entry.bytes.length;
        return {
          ContentLength: length,
          VersionId: entry.versionId,
          ETag: entry.etag,
          ...(options.lastModified ? { LastModified: options.lastModified } : {}),
        };
      }
      if (command instanceof CopyObjectCommand) {
        copies.push(command.input);
        const rawSource = command.input.CopySource!;
        const [pathPart, queryPart] = rawSource.split('?');
        const sourceKey = pathPart!.split('/').slice(1).join('/');
        const source = objects.get(sourceKey);
        if (!source) throw s3Error('NoSuchKey', 404);
        if (queryPart) {
          const requestedVersion = new URLSearchParams(queryPart).get('versionId');
          if (requestedVersion && requestedVersion !== source.versionId) throw s3Error('NoSuchVersion', 404);
        }
        if (command.input.CopySourceIfMatch && command.input.CopySourceIfMatch !== source.etag) {
          throw s3Error('PreconditionFailed', 412);
        }
        const destBytes = options.tamperCopyBytes ? Buffer.from(options.tamperCopyBytes) : Buffer.from(source.bytes);
        const destVersion = options.copiedVersionId ?? options.copyVersionId ?? options.versionId ?? 'v1';
        objects.set(command.input.Key!, { bytes: destBytes, versionId: destVersion, etag: '"dest-etag"' });
        const checksum =
          options.copyChecksum ??
          (command.input.ChecksumAlgorithm === 'SHA256' ? createHash('sha256').update(destBytes).digest('base64') : undefined);
        return {
          VersionId: destVersion,
          ...(options.omitCopyChecksum
            ? {}
            : {
                CopyObjectResult: {
                  ChecksumSHA256: checksum,
                  ...(options.copyChecksumType ? { ChecksumType: options.copyChecksumType } : {}),
                },
              }),
        };
      }
      if (command instanceof GetObjectCommand) {
        gets.push(command.input);
        if (options.getError) throw options.getError;
        const entry = objects.get(command.input.Key!);
        if (!entry) throw s3Error('NoSuchKey', 404);
        const cfg = options.getStream;
        return {
          ContentLength: entry.bytes.length,
          VersionId: entry.versionId,
          Body: {
            transformToWebStream: () => {
              if (!cfg) {
                return new ReadableStream<Uint8Array>({
                  start(controller) {
                    for (let at = 0; at < entry.bytes.length; at += 1_000_000) controller.enqueue(entry.bytes.subarray(at, at + 1_000_000));
                    controller.close();
                  },
                });
              }
              let at = 0;
              return new ReadableStream<Uint8Array>({
                async pull(controller) {
                  if (at >= entry.bytes.length) {
                    controller.close();
                    return;
                  }
                  if (cfg.stallAfterBytes !== undefined && at >= cfg.stallAfterBytes) {
                    await new Promise(() => undefined);
                    return;
                  }
                  await new Promise((resolve) => setTimeout(resolve, cfg.delayMs));
                  const next = Math.min(entry.bytes.length, at + cfg.chunkBytes);
                  controller.enqueue(entry.bytes.subarray(at, next));
                  at = next;
                },
              });
            },
          },
        };
      }
      if (command instanceof DeleteObjectCommand) {
        deletes.push(command.input.Key!);
        objects.delete(command.input.Key!);
        return {};
      }
      throw new Error(`unexpected command ${(command as object).constructor.name}`);
    },
  } as unknown as S3Sender;
  const rawObjects = {
    get: (k: string) => objects.get(k)?.bytes,
    set: (k: string, b: Buffer) => objects.set(k, { bytes: b, versionId: options.versionId ?? 'v1', etag: '"preset"' }),
    keys: () => objects.keys(),
    get size() {
      return objects.size;
    },
  };
  return { store: new S3BlobStore(client, 'ludy-files', { presigner: {} as never, ...options.store }), objects: rawObjects, uploads, sent, creates, partInputs, completeInputs, copies, heads, gets, deletes };
}

const orgId = randomUUID();
const directory = `org/${orgId}`;
const place = ({ sha256 }: { sha256: string }) => fileKey(orgId, sha256);

describe('S3BlobStore streamed write', () => {
  it('uploads parts of 8 MiB with their checksums, copies to the content address and leaves only that object', async () => {
    const { store, objects, sent } = fakeS3();
    const bytes = randomBytes(PART * 2 + 12345);
    const write = await store.beginStagedWrite(directory);
    for (let at = 0; at < bytes.length; at += 3_000_000) await write.write(bytes.subarray(at, at + 3_000_000));
    const stored = await write.commit(place, 'video/webm');
    expect(stored).toEqual({ key: fileKey(orgId, sha256Hex(bytes)), generation: 's3:v1', sha256: sha256Hex(bytes), size: bytes.length, created: true });
    expect([...objects.keys()]).toEqual([stored.key]);
    expect(objects.get(stored.key)!.equals(bytes)).toBe(true);
    expect(sent.filter((c) => c === 'UploadPartCommand')).toHaveLength(3);
    expect(sent.at(-1)).toBe('DeleteObjectCommand');
    expect(sent).not.toContain('AbortMultipartUploadCommand');
    await write.abort();
  });

  it('writes a temporary video under tmp/<org_id>/, to its content address and nowhere else, and refuses a tmp/ directory that is not an org (#3341)', async () => {
    const { store, objects } = fakeS3();
    const bytes = randomBytes(12345);
    const write = await store.beginStagedWrite(`tmp/${orgId}`);
    await write.write(bytes);
    const stored = await write.commit(({ sha256 }) => tmpKey(orgId, sha256), 'application/octet-stream');
    expect(stored.key).toBe(tmpKey(orgId, sha256Hex(bytes)));
    expect([...objects.keys()]).toEqual([stored.key]);
    // A write begun for tmp/ cannot place an org/ key, and a directory that is not an org id is refused before anything is started.
    const other = await store.beginStagedWrite(`tmp/${orgId}`);
    await other.write(bytes);
    await expect(other.commit(({ sha256 }) => fileKey(orgId, sha256), 'application/octet-stream')).rejects.toThrow(/outside the directory/);
    await expect(store.beginStagedWrite('tmp/not-an-org')).rejects.toThrow(/invalid storage directory/);
    await expect(store.beginStagedWrite('tmp')).rejects.toThrow(/invalid storage directory/);
    await expect(store.beginStagedWrite('staging/x')).rejects.toThrow(/invalid storage directory/);
  });

  it('copies to the content address without the tags of the staging object, so an upload cannot carry the retention tag (#2789)', async () => {
    const { store, copies } = fakeS3();
    const write = await store.beginStagedWrite(directory);
    await write.write(randomBytes(5000));
    await write.commit(place, 'video/webm');
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ MetadataDirective: 'REPLACE', TaggingDirective: 'REPLACE' });
    expect(copies[0]).not.toHaveProperty('Tagging');
  });

  it('sends no tagging header where the store has no tagging (versioning off as on R2, or GCS interoperability)', async () => {
    for (const store of [{ versioning: 'off' as const }, { flavor: 'gcs' as const }]) {
      const { store: blobs, copies } = fakeS3({ store });
      const write = await blobs.beginStagedWrite(directory);
      await write.write(randomBytes(5000));
      await write.commit(place, 'video/webm');
      expect(copies[0]).toMatchObject({ MetadataDirective: 'REPLACE' });
      expect(copies[0]).not.toHaveProperty('TaggingDirective');
    }
  });

  it('refuses an object whose stored size is not what was written, and cleans up', async () => {
    const { store, objects, sent } = fakeS3({ shortBy: 1 });
    const write = await store.beginStagedWrite(directory);
    await write.write(randomBytes(5000));
    await expect(write.commit(place, 'audio/webm')).rejects.toThrow(/5000 were written/);
    expect(objects.size).toBe(0);
    expect(sent).not.toContain('CopyObjectCommand');
  });

  it('accepts a key that already holds the same bytes, and refuses one that holds other bytes', async () => {
    const same = fakeS3();
    const bytes = randomBytes(4000);
    same.objects.set(fileKey(orgId, sha256Hex(bytes)), Buffer.from(bytes));
    const write = await same.store.beginStagedWrite(directory);
    await write.write(bytes);
    await expect(write.commit(place, 'audio/webm')).resolves.toMatchObject({ sha256: sha256Hex(bytes), generation: 's3:v1', created: false });
    expect(same.sent).not.toContain('CopyObjectCommand');
    expect(same.objects.size).toBe(1);

    const other = fakeS3();
    other.objects.set(fileKey(orgId, sha256Hex(bytes)), Buffer.from('tampered contents, same length?'));
    const second = await other.store.beginStagedWrite(directory);
    await second.write(bytes);
    await expect(second.commit(place, 'audio/webm')).rejects.toBeInstanceOf(BlobConflictError);
    expect([...other.objects.keys()]).toEqual([fileKey(orgId, sha256Hex(bytes))]);
  });

  it('refuses a key outside the directory of the write, and cleans up', async () => {
    const { store, objects, sent } = fakeS3();
    const write = await store.beginStagedWrite(directory);
    await write.write(randomBytes(100));
    await expect(write.commit(({ sha256 }) => fileKey(randomUUID(), sha256), 'audio/webm')).rejects.toThrow(/outside the directory/);
    expect(objects.size).toBe(0);
    expect(sent).not.toContain('CopyObjectCommand');
  });

  it('refuses a key that is not the content address of what was written', async () => {
    const { store, objects } = fakeS3();
    const write = await store.beginStagedWrite(directory);
    await write.write(randomBytes(100));
    await expect(write.commit(() => fileKey(orgId, sha256Hex('other')), 'audio/webm')).rejects.toThrow(/does not match/);
    expect(objects.size).toBe(0);
  });

  it('aborts the multipart upload and deletes the staging key when abandoned', async () => {
    const { store, uploads, sent } = fakeS3();
    const write = await store.beginStagedWrite(directory);
    await write.write(randomBytes(PART + 10));
    await write.abort();
    expect([...uploads.values()].every((u) => u.aborted)).toBe(true);
    expect(sent.slice(-2)).toEqual(['AbortMultipartUploadCommand', 'DeleteObjectCommand']);
  });

  it('refuses a directory that is not an org directory', async () => {
    await expect(fakeS3().store.beginStagedWrite('staging')).rejects.toThrow(/invalid storage directory/);
  });

  it('refreshes stale (>= 3h) org/ objects during staged commit dedupe and returns the new version without deleting on mismatch (#5009)', async () => {
    const now = new Date('2026-12-01T10:00:00Z');
    const staleDate = new Date(now.getTime() - 4 * 60 * 60 * 1000);
    const { store, objects, copies } = fakeS3({
      versionId: 'v-old',
      copyVersionId: 'v-fresh',
      lastModified: staleDate,
      store: { now: () => now },
    });
    const bytes = randomBytes(128);
    const key = fileKey(orgId, sha256Hex(bytes));
    objects.set(key, bytes);

    const write = await store.beginStagedWrite(directory);
    await write.write(bytes);
    const committed = await write.commit(place, 'application/pdf');
    expect(committed).toEqual({
      key,
      generation: 's3:v-fresh',
      sha256: sha256Hex(bytes),
      size: bytes.length,
      created: false,
    });
    expect(copies).toHaveLength(1);
    expect([...objects.keys()]).toEqual([key]);

    // When a stale dedupe refresh copy lands with a mismatched ContentLength, the existing live blob is NOT deleted.
    const mismatch = fakeS3({
      versionId: 'v-old',
      copyVersionId: 'v-fresh',
      lastModified: staleDate,
      shortAfterCopy: true,
      store: { now: () => now },
    });
    mismatch.objects.set(key, bytes);
    const write2 = await mismatch.store.beginStagedWrite(directory);
    await write2.write(bytes);
    await expect(write2.commit(place, 'application/pdf')).rejects.toThrow(/stored blob has/);
    expect(mismatch.sent.filter((c) => c === 'DeleteObjectCommand')).toHaveLength(1);
    expect(mismatch.objects.get(key)?.equals(bytes)).toBe(true);
  });

  it('pins CopyObject source (versionId and CopySourceIfMatch), requests SHA256 checksum, and pins post-copy HEAD (#2843 N2)', async () => {
    const { store, copies, heads, gets } = fakeS3({
      stagingVersionId: 'v-stage-9',
      stagingEtag: '"etag-stage-9"',
      copiedVersionId: 'v-copy-1',
      concurrentOverwrite: { versionId: 'v-other', bytes: Buffer.from('wrong-size') },
    });
    const bytes = randomBytes(5000);
    const write = await store.beginStagedWrite(directory);
    await write.write(bytes);
    const stored = await write.commit(place, 'video/webm');
    expect(stored.generation).toBe('s3:v-copy-1');
    expect(copies[0]).toMatchObject({
      CopySource: expect.stringMatching(/\?versionId=v-stage-9$/),
      CopySourceIfMatch: '"etag-stage-9"',
      ChecksumAlgorithm: 'SHA256',
    });
    // Server confirmed part checksums and CopyObject SHA256: no GetObject read-back needed.
    expect(gets).toHaveLength(0);
    // Post-copy HeadObject was pinned to copied.VersionId, ignoring any concurrent overwrite on the key.
    expect(heads.at(-1)).toMatchObject({ Key: stored.key, VersionId: 'v-copy-1' });
  });

  it('omits ?versionId= in CopySource on GCS and versioning=off, and asks for the copy checksum only where it is taken: not on GCS and not on versioning=off, R2 (#2843 N2, #5814)', async () => {
    const off = fakeS3({ store: { versioning: 'off' }, stagingEtag: '"etag-s"', stagingVersionId: 'v-ignored' });
    const wOff = await off.store.beginStagedWrite(directory);
    await wOff.write(randomBytes(2048));
    await wOff.commit(place, 'video/webm');
    expect(off.creates[0]).toMatchObject({ ChecksumAlgorithm: 'SHA256' });
    expect((off.copies[0] as { CopySource: string }).CopySource).not.toContain('?versionId=');
    // Versioning off (Cloudflare R2): no copy checksum is asked for (R2 lists the header as not implemented), so none comes back and the object is read back and hashed.
    expect(off.copies[0]).toMatchObject({ CopySourceIfMatch: '"etag-s"' });
    expect(off.copies[0]).not.toHaveProperty('ChecksumAlgorithm');
    expect(off.gets).toHaveLength(1);

    const gcs = fakeS3({ store: { flavor: 'gcs' }, stagingEtag: '"etag-g"', stagingVersionId: 'v-ignored' });
    const wGcs = await gcs.store.beginStagedWrite(directory);
    await wGcs.write(randomBytes(2048));
    await wGcs.commit(place, 'video/webm');
    expect(gcs.creates[0]).not.toHaveProperty('ChecksumAlgorithm');
    expect((gcs.copies[0] as { CopySource: string }).CopySource).not.toContain('?versionId=');
    expect(gcs.copies[0]).toMatchObject({ CopySourceIfMatch: '"etag-g"' });
    expect(gcs.copies[0]).not.toHaveProperty('ChecksumAlgorithm');
    expect(gcs.gets).toHaveLength(1);
  });

  it('deletes destination and throws if CopyObject SHA256 checksum mismatches (#2843 N2, N6)', async () => {
    const wrong = createHash('sha256').update('wrong').digest('base64');
    const { store, objects, deletes } = fakeS3({ copyChecksum: wrong });
    const write = await store.beginStagedWrite(directory);
    await write.write(randomBytes(4096));
    await expect(write.commit(place, 'video/webm')).rejects.toThrow(/sha256 check/);
    expect(objects.size).toBe(0);
    expect(deletes.some((k) => k.startsWith('org/'))).toBe(true);
  });

  it('falls back to pinned digestCurrent on omitted part checksums or composite/-N CopyObject checksums, and skips it on confirmed FULL_OBJECT (#2843 N3)', async () => {
    const omittedParts = fakeS3({ omitPartChecksum: true, omitCopyChecksum: true, copiedVersionId: 'v-r2' });
    const bytes = randomBytes(4096);
    const w1 = await omittedParts.store.beginStagedWrite(directory);
    await w1.write(bytes);
    const stored = await w1.commit(place, 'audio/webm');
    expect(stored.sha256).toBe(sha256Hex(bytes));
    expect(omittedParts.gets).toHaveLength(1);
    expect(omittedParts.gets[0]).toMatchObject({ Key: stored.key, VersionId: 'v-r2' });

    // Omitted part checksums + CopyObject ChecksumType === 'FULL_OBJECT' matching digest: skips redundant digestCurrent.
    const fullCopy = fakeS3({ omitPartChecksum: true, copyChecksumType: 'FULL_OBJECT', copiedVersionId: 'v-full' });
    const wFull = await fullCopy.store.beginStagedWrite(directory);
    await wFull.write(bytes);
    await expect(wFull.commit(place, 'audio/webm')).resolves.toMatchObject({ sha256: sha256Hex(bytes), generation: 's3:v-full' });
    expect(fullCopy.gets).toHaveLength(0);

    // Explicit ChecksumType: 'COMPOSITE' falls back to digestCurrent.
    const composite = fakeS3({ copyChecksumType: 'COMPOSITE', copyChecksum: 'composite-digest-1', copiedVersionId: 'v-comp' });
    const w2 = await composite.store.beginStagedWrite(directory);
    await w2.write(bytes);
    await expect(w2.commit(place, 'audio/webm')).resolves.toMatchObject({ sha256: sha256Hex(bytes), generation: 's3:v-comp' });
    expect(composite.gets).toHaveLength(1);

    // Omitted ChecksumType with a `-<partCount>` composite suffix (e.g. `...-2`) must fall back to digestCurrent instead of falsely failing.
    const omittedTypeComposite = fakeS3({
      copyChecksum: `${createHash('sha256').update('parts').digest('base64')}-2`,
      copiedVersionId: 'v-comp-suffix',
    });
    const wSuffix = await omittedTypeComposite.store.beginStagedWrite(directory);
    await wSuffix.write(bytes);
    await expect(wSuffix.commit(place, 'audio/webm')).resolves.toMatchObject({ sha256: sha256Hex(bytes), generation: 's3:v-comp-suffix' });
    expect(omittedTypeComposite.gets).toHaveLength(1);

    const tampered = fakeS3({ omitPartChecksum: true, omitCopyChecksum: true, tamperCopyBytes: Buffer.alloc(4096, 0xaa) });
    const w3 = await tampered.store.beginStagedWrite(directory);
    await w3.write(bytes);
    await expect(w3.commit(place, 'audio/webm')).rejects.toThrow(/sha256 check/);
    expect(tampered.objects.size).toBe(0);
  });

  it('logs a failed multipart abort once without PII, secrets, or URLs, and ignores a throwing logger (#2843 N4)', async () => {
    const logs: string[] = [];
    const err = Object.assign(new Error('secret https://internal.example/endpoint access denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
    const { store } = fakeS3({ abortError: err, store: { log: (m) => logs.push(m) } });
    const write = await store.beginStagedWrite(directory);
    await write.write(randomBytes(1024));
    await write.abort();
    await write.abort();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^multipart upload abort failed for staging\/[0-9a-f]{64}: AccessDenied \(status 403\)$/);
    expect(logs[0]).not.toMatch(/https?:\/\//);

    // A failing logger in cleanup() must not mask the underlying commit/abort outcome.
    const noisy = fakeS3({
      abortError: err,
      store: {
        log: () => {
          throw new Error('logger broken');
        },
      },
    });
    const wNoisy = await noisy.store.beginStagedWrite(directory);
    await wNoisy.write(randomBytes(512));
    await expect(wNoisy.abort()).resolves.toBeUndefined();
  });

  it('never deletes content-addressed keys on transient post-CopyObject errors, but cleans up proven mismatches and random keys (#2843 N6)', async () => {
    const bytes = randomBytes(2048);
    const key = place({ sha256: sha256Hex(bytes) });

    // Transient HeadObject 500 after CopyObject on org/ must NOT delete key.
    const headFailed = fakeS3({ postCopyHeadError: s3Error('InternalError', 500) });
    const w1 = await headFailed.store.beginStagedWrite(directory);
    await w1.write(bytes);
    await expect(w1.commit(place, 'video/webm')).rejects.toMatchObject({ name: 'InternalError' });
    expect(headFailed.deletes.filter((k) => k === key)).toEqual([]);
    expect(headFailed.objects.get(key)?.equals(bytes)).toBe(true);

    // Transient digestCurrent failure after CopyObject on org/ must NOT delete key.
    const getFailed = fakeS3({ omitCopyChecksum: true, getError: s3Error('ServiceUnavailable', 503) });
    const wGet = await getFailed.store.beginStagedWrite(directory);
    await wGet.write(bytes);
    await expect(wGet.commit(place, 'video/webm')).rejects.toMatchObject({ name: 'ServiceUnavailable' });
    expect(getFailed.deletes.filter((k) => k === key)).toEqual([]);
    expect(getFailed.objects.get(key)?.equals(bytes)).toBe(true);

    // Missing VersionId (BlobStoreVersioningError) after CopyObject on org/ must NOT delete key.
    const noVersion = fakeS3({ versionId: 'null', copiedVersionId: 'null', stagingVersionId: 'null' });
    const w2 = await noVersion.store.beginStagedWrite(directory);
    await w2.write(bytes);
    await expect(w2.commit(place, 'video/webm')).rejects.toThrow(/returned no object version/);
    expect(noVersion.deletes.filter((k) => k === key)).toEqual([]);
    expect(noVersion.objects.get(key)?.equals(bytes)).toBe(true);

    // Proven landed size mismatch on org/ MUST delete key.
    const wrongSize = fakeS3({ postCopyLandedLength: 10 });
    const wSize = await wrongSize.store.beginStagedWrite(directory);
    await wSize.write(bytes);
    await expect(wSize.commit(place, 'video/webm')).rejects.toThrow(/10 bytes, 2048 were written/);
    expect(wrongSize.deletes).toContain(key);
    expect(wrongSize.objects.size).toBe(0);

    // Non-content-addressed random key (conversation/) DOES clean up on post-CopyObject failure.
    const convDir = `conversation/${orgId}`;
    const convKey = conversationKey(orgId, newConversationBlobId());
    const convFailed = fakeS3({ postCopyHeadError: s3Error('InternalError', 500) });
    const wConv = await convFailed.store.beginStagedWrite(convDir);
    await wConv.write(bytes);
    await expect(wConv.commit(() => convKey, 'image/png')).rejects.toMatchObject({ name: 'InternalError' });
    expect(convFailed.deletes).toContain(convKey);
    expect(convFailed.objects.size).toBe(0);
  });

  it('uses a per-chunk idle timeout in digestCurrent so active streams outlast it while stalled streams abort (#2843)', async () => {
    const bytes = randomBytes(3072);
    // 3 chunks * 40ms = 120ms total > 70ms idle timeout, but each chunk arrives within 70ms -> succeeds.
    const active = fakeS3({
      omitCopyChecksum: true,
      store: { verifyIdleTimeoutMs: 70 },
      getStream: { chunkBytes: 1024, delayMs: 40 },
    });
    const wActive = await active.store.beginStagedWrite(directory);
    await wActive.write(bytes);
    await expect(wActive.commit(place, 'audio/webm')).resolves.toMatchObject({ sha256: sha256Hex(bytes), created: true });

    // Stalled after the first chunk -> aborts cleanly with TimeoutError and preserves content-addressed key.
    const stalled = fakeS3({
      omitCopyChecksum: true,
      store: { verifyIdleTimeoutMs: 50 },
      getStream: { chunkBytes: 1024, delayMs: 10, stallAfterBytes: 1024 },
    });
    const key = place({ sha256: sha256Hex(bytes) });
    const wStalled = await stalled.store.beginStagedWrite(directory);
    await wStalled.write(bytes);
    await expect(wStalled.commit(place, 'audio/webm')).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(stalled.deletes.filter((k) => k === key)).toEqual([]);
  });

  it('omits ChecksumAlgorithm on CreateMultipartUploadCommand for GCS while keeping digestCurrent verification active (#2843)', async () => {
    const bytes = randomBytes(2048);
    const gcsTampered = fakeS3({
      store: { flavor: 'gcs' },
      omitPartChecksum: true,
      omitCopyChecksum: true,
      tamperCopyBytes: Buffer.alloc(2048, 0xbb),
    });
    const wGcs = await gcsTampered.store.beginStagedWrite(directory);
    await wGcs.write(bytes);
    await expect(wGcs.commit(place, 'video/webm')).rejects.toThrow(/sha256 check/);
    expect(gcsTampered.creates[0]).not.toHaveProperty('ChecksumAlgorithm');
    expect(gcsTampered.copies[0]).not.toHaveProperty('ChecksumAlgorithm');
    expect(gcsTampered.gets).toHaveLength(1);
    expect(gcsTampered.objects.size).toBe(0);
  });

  it('sends no checksum on a part or in the complete body of a GCS upload, as the server that refuses them takes it, and keeps them on S3 (#5870)', async () => {
    const bytes = randomBytes(2048);
    const gcs = fakeS3({ store: { flavor: 'gcs' }, omitPartChecksum: true, omitCopyChecksum: true });
    const wGcs = await gcs.store.beginStagedWrite(directory);
    await wGcs.write(bytes);
    const stored = await wGcs.commit(place, 'video/webm');
    expect(stored.size).toBe(bytes.length);
    expect(gcs.creates[0]).not.toHaveProperty('ChecksumAlgorithm');
    expect(gcs.partInputs).toHaveLength(1);
    expect(gcs.partInputs[0]).not.toHaveProperty('ChecksumSHA256');
    expect((gcs.completeInputs[0] as { MultipartUpload: { Parts: Array<Record<string, unknown>> } }).MultipartUpload.Parts[0]).not.toHaveProperty('ChecksumSHA256');
    // The bytes were still verified by reading the copy back.
    expect(gcs.gets).toHaveLength(1);

    const s3 = fakeS3({});
    const wS3 = await s3.store.beginStagedWrite(directory);
    await wS3.write(bytes);
    await wS3.commit(place, 'video/webm');
    expect(s3.creates[0]).toMatchObject({ ChecksumAlgorithm: 'SHA256' });
    expect(s3.partInputs[0]).toHaveProperty('ChecksumSHA256');
    expect((s3.completeInputs[0] as { MultipartUpload: { Parts: Array<Record<string, unknown>> } }).MultipartUpload.Parts[0]).toHaveProperty('ChecksumSHA256');
  });

  it('ends a read-back that keeps trickling at the total deadline, though no chunk stalls past the idle timeout (#5815)', async () => {
    const bytes = randomBytes(4096);
    // 8 chunks * 40ms = 320ms in all: every chunk comes within the 200ms idle timeout, but the whole read outlasts its 120ms total deadline.
    const trickle = fakeS3({
      omitCopyChecksum: true,
      store: { verifyIdleTimeoutMs: 200, verifyTotalTimeoutMs: 120 },
      getStream: { chunkBytes: 512, delayMs: 40 },
    });
    const key = place({ sha256: sha256Hex(bytes) });
    const w = await trickle.store.beginStagedWrite(directory);
    await w.write(bytes);
    await expect(w.commit(place, 'audio/webm')).rejects.toHaveProperty('name', 'TimeoutError');
    // Unverified, not proven bad: the content-addressed key is kept (a concurrent writer may hold it), as for a stall.
    expect(trickle.deletes.filter((k) => k === key)).toEqual([]);

    // The same stream within the total deadline is verified.
    const ok = fakeS3({
      omitCopyChecksum: true,
      store: { verifyIdleTimeoutMs: 200, verifyTotalTimeoutMs: 2000 },
      getStream: { chunkBytes: 512, delayMs: 10 },
    });
    const wOk = await ok.store.beginStagedWrite(directory);
    await wOk.write(bytes);
    await expect(wOk.commit(place, 'audio/webm')).resolves.toMatchObject({ sha256: sha256Hex(bytes), created: true });
  });

  it('rejects non-positive, non-finite or timer-overflowing verifyTotalTimeoutMs values (#5815)', () => {
    const client = { send: async () => ({}) } as unknown as S3Sender;
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() => new S3BlobStore(client, 'ludy-files', { verifyTotalTimeoutMs: invalid })).toThrow(RangeError);
    }
  });

  it('rejects non-positive or non-finite verifyIdleTimeoutMs values (#2843)', () => {
    const client = { send: async () => ({}) } as unknown as S3Sender;
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => new S3BlobStore(client, 'ludy-files', { verifyIdleTimeoutMs: invalid })).toThrow(RangeError);
    }
  });
});

describe('S3BlobStore openStaged', () => {
  it('streams a staged object in pieces and refuses a declared size over the cap before reading', async () => {
    const { store, objects } = fakeS3();
    const key = newStagingKey();
    const bytes = randomBytes(2_500_000);
    objects.set(key, bytes);
    const opened = await store.direct!.openStaged!(key, bytes.length);
    expect(opened.size).toBe(bytes.length);
    const pieces: Buffer[] = [];
    for await (const piece of opened.chunks) pieces.push(Buffer.from(piece));
    expect(pieces.length).toBeGreaterThan(1);
    expect(Buffer.concat(pieces).equals(bytes)).toBe(true);
    await expect(store.direct!.openStaged!(key, bytes.length - 1)).rejects.toBeInstanceOf(BlobTooLargeError);
    await expect(store.direct!.openStaged!(newStagingKey(), 10)).rejects.toBeInstanceOf(BlobNotFoundError);
    await expect(store.direct!.openStaged!(fileKey(orgId, sha256Hex('x')), 10)).rejects.toThrow(/invalid staging key/);
    await expect(store.direct!.openStaged!(key, Number.NaN)).rejects.toThrow(/invalid read cap/);
  });

  const bodyOf = (pieces: number[], onCancel?: () => void) => ({
    transformToWebStream: () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const size of pieces) controller.enqueue(new Uint8Array(size));
          controller.close();
        },
        cancel: () => onCancel?.(),
      }),
  });
  const storeAnswering = (answer: () => unknown) => new S3BlobStore({ send: async () => answer() } as unknown as S3Sender, 'ludy-files', { presigner: {} as never });

  it('stops a body that passes the cap while it streams, though it declared less', async () => {
    const store = storeAnswering(() => ({ ContentLength: 500, Body: bodyOf([600, 600]) }));
    const opened = await store.direct!.openStaged!(newStagingKey(), 1000);
    expect(opened.size).toBe(500);
    await expect((async () => { for await (const piece of opened.chunks) void piece; })()).rejects.toBeInstanceOf(BlobTooLargeError);
  });

  it('refuses an object that declares no length and closes its body instead of leaving the read open', async () => {
    let cancelled = false;
    const store = storeAnswering(() => ({ Body: bodyOf([10], () => (cancelled = true)) }));
    await expect(store.direct!.openStaged!(newStagingKey(), 1000)).rejects.toThrow(/declares no length/);
    expect(cancelled).toBe(true);
  });
});
