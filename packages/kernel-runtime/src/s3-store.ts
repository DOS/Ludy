import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectLockConfigurationCommand,
  GetObjectRetentionCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  PutObjectTaggingCommand,
  PutObjectRetentionCommand,
  S3Client,
  UploadPartCommand,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { EgressError, egressTarget, isPublicAddress } from './egress.ts';
import {
  BlobConflictError,
  BlobIntegrityError,
  BlobNotFoundError,
  BlobTooLargeError,
  BlobWrongOrgError,
  DOWNLOAD_TTL_SECONDS,
  UPLOAD_TTL_SECONDS,
  assertContentAddress,
  assertListArgs,
  assertRange,
  assertReadCap,
  assertStagedKey,
  assertStorageKey,
  contentGeneration,
  isContentAddressedKey,
  isListedKey,
  isStagingKey,
  newStagingKey,
  sha256Hex,
  versionOf,
  type BlobListing,
  type BlobRef,
  type BlobStream,
  type BlobDeleteOptions,
  type BlobStore,
  type DirectTransfers,
  type EvidenceHolds,
  type FetchUrls,
  type ListPrefix,
  type ListedBlob,
  type PresignedUpload,
  type StagedWrite,
  type StagingSweep,
} from './storage.ts';

// required: every write must come back with an object version (S3 VersionId, GCS generation), or the store fails
// closed; this is the default and what evidence buckets need (ADR-0013). off: the bucket has no versioning (for
// example Cloudflare R2), generations are content:<sha256> and integrity rests on the sha256 check alone.
// Parts of a streamed write (S3 needs at least 5 MiB for all but the last).
const MULTIPART_PART_BYTES = 8 * 1024 * 1024;
// Re-uploading matching bytes onto an org/ object older than 3 hours refreshes LastModified (and creates a fresh
// version when versioned) so concurrent orphan GC sweeps (6h cutoff) cannot reap an object before commit (#5009).
const ORG_DEDUPE_REFRESH_MS = 3 * 60 * 60 * 1000;

export type S3Versioning = 'required' | 'off';

export interface S3StoreOptions {
  bucket: string;
  region: string;
  // Omit for AWS S3. Set it for MinIO, Cloudflare R2, GCS interoperability (https://storage.googleapis.com) and others.
  endpoint?: string | undefined;
  // Static credentials. Omit both to use the SDK's default chain (environment, instance or workload identity).
  accessKeyId?: string | undefined;
  secretAccessKey?: string | undefined;
  // Path-style URLs (endpoint/bucket/key). MinIO and most self-hosted servers need it.
  forcePathStyle?: boolean | undefined;
  versioning?: S3Versioning | undefined;
  // Presigned URLs for browsers (plan §7.6): on unless false.
  presign?: boolean | undefined;
  // Signed read URLs for platforms that fetch media by URL (#2192): on unless false (#2208) and the endpoint is a
  // public https address (#2201: private/loopback/link-local IPs and internal hostnames are refused automatically).
  // false is the explicit opt-out for a deployment whose external-looking https host is still internal or must never
  // hand a platform a signed address.
  platformFetchUrls?: boolean | undefined;
  // The endpoint browsers reach, when it differs from `endpoint` (for example http://localhost:9000 for a MinIO the
  // kernel reaches as http://minio:9000). The host is part of the signature, so presigned URLs are signed for it.
  publicEndpoint?: string | undefined;
  // Object Lock retention on the parts of fiscal year archive packages (archive/ keys, issue #922). The bucket must
  // have Object Lock enabled. Absent: the bucket's default retention, if any, applies.
  archiveLock?: ArchiveLock | undefined;
}

export interface ArchiveLock {
  mode: 'GOVERNANCE' | 'COMPLIANCE';
  retentionDays: number;
}

// The lock mode of evidence holds (owner decision on issue #1009): an operator with s3:BypassGovernanceRetention can
// still lift one, for a court order or a mistake; COMPLIANCE would let nobody.
export const EVIDENCE_LOCK_MODE = 'GOVERNANCE';

// The only client method the store uses; S3Client satisfies it and unit tests pass a fake.
export type S3Sender = Pick<S3Client, 'send'>;

const GOOGLE_HOST = 'storage.googleapis.com';
const INTERNAL_HOST_SUFFIXES = ['.localhost', '.internal', '.local', '.localdomain', '.arpa', '.lan', '.home', '.intranet', '.corp', '.private'] as const;

// Whether a URL is a public https address a third-party platform can reach over the internet (#2201): reuses the
// egress guard's URL and IP range checks so loopback, private, link-local, metadata, CGNAT, and internal hostnames
// are rejected before signing or sending a signed media URL.
export function isPublicPlatformUrl(raw: string): boolean {
  let url: URL;
  try {
    url = egressTarget(raw, true);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (isIP(host) !== 0) return isPublicAddress(host);
  if (host === 'localhost' || !host.includes('.')) return false;
  return !INTERNAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}
const CONFLICT_RETRIES = 3;
// ListObjectsV2 returns at most 1000 keys per page; the sweep deletes this many keys at a time.
const LIST_PAGE = 1000;
const SWEEP_DELETES_IN_FLIGHT = 10;
// The most a platform fetch URL checks by sha256 before signing: a Social video is the largest file (500 MB, #414),
// streamed through sha256 without buffering in memory.
const FETCH_VERIFY_MAX_BYTES = 500 * 1024 * 1024;
const FETCH_VERIFY_TIMEOUT_MS = 45_000;
// The slowest read-back the staged commit tolerates when it hashes an object it just copied (GCS and R2 confirm no part checksums, so every upload is read back in full): the total deadline of that read
// is the size over this rate, never less than FETCH_VERIFY_TIMEOUT_MS (a 2 GB video: 2048 s). The per-chunk idle timer still ends a stall at once; this ends a stream that keeps trickling (#5815).
const VERIFY_MIN_BYTES_PER_SECOND = 1024 * 1024;

function isGoogle(endpoint: string | undefined): boolean {
  return Boolean(endpoint) && new URL(endpoint as string).hostname === GOOGLE_HOST;
}

// Limits on one S3 call, for a caller that must not wait for ever on a store that takes the connection and never
// answers (the prober's marker check, which runs in a loop). Left out: the SDK's defaults, which set no limit.
export interface S3ClientTimeouts {
  // Milliseconds to open a connection.
  connectionTimeoutMs?: number | undefined;
  // Milliseconds from sending a request until its response headers arrive; past it the call fails. A body that stalls
  // after the headers is not covered: bound the call with an abort signal as well.
  requestTimeoutMs?: number | undefined;
  // Attempts per call, the first included (the SDK's default is 3).
  maxAttempts?: number | undefined;
}

export function createS3Client(options: S3StoreOptions, endpoint: string | undefined = options.endpoint, timeouts: S3ClientTimeouts = {}): S3Client {
  const config: S3ClientConfig = {
    region: options.region,
    forcePathStyle: options.forcePathStyle ?? false,
    // The store sends its own sha256 with every object. The SDK's default CRC32 trailers (aws-chunked bodies)
    // are refused by several S3-compatible servers, so they are only sent where an operation requires them.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  };
  if (endpoint) config.endpoint = endpoint;
  const handler: { connectionTimeout?: number; requestTimeout?: number; throwOnRequestTimeout?: boolean } = {};
  if (timeouts.connectionTimeoutMs !== undefined) handler.connectionTimeout = timeouts.connectionTimeoutMs;
  if (timeouts.requestTimeoutMs !== undefined) {
    handler.requestTimeout = timeouts.requestTimeoutMs;
    // Without this the handler only logs a warning when a request runs past requestTimeout.
    handler.throwOnRequestTimeout = true;
  }
  if (Object.keys(handler).length > 0) config.requestHandler = handler;
  if (timeouts.maxAttempts !== undefined) config.maxAttempts = timeouts.maxAttempts;
  if (options.accessKeyId && options.secretAccessKey) {
    config.credentials = { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey };
  }
  const client = new S3Client(config);
  if (isGoogle(endpoint)) {
    // GCS states the create-only precondition as a generation match (plan §7.6: x-goog-if-generation-match: 0), names
    // an object version `generation` instead of `versionId`, and returns it in x-goog-generation. Not yet run
    // against GCS (T7).
    client.middlewareStack.add(
      (next, context) => async (args) => {
        const request = args.request as { headers?: Record<string, string>; query?: Record<string, string | string[] | null> };
        const headers = request.headers;
        if (context.commandName === 'PutObjectCommand' && headers?.['if-none-match'] === '*') {
          delete headers['if-none-match'];
          headers['x-goog-if-generation-match'] = '0';
        }
        const query = request.query;
        if (query && typeof query.versionId === 'string') {
          query.generation = query.versionId;
          delete query.versionId;
        }
        return next(args);
      },
      { step: 'build', name: 'croveGoogleGenerationPrecondition' },
    );
    client.middlewareStack.add(
      (next) => async (args) => {
        const result = await next(args);
        const generation = (result.response as { headers?: Record<string, string> } | undefined)?.headers?.['x-goog-generation'];
        const output = result.output as { VersionId?: string } | undefined;
        if (generation && output && typeof output === 'object') output.VersionId = generation;
        return result;
      },
      { step: 'initialize', name: 'croveGoogleGenerationResult' },
    );
  }
  return client;
}

// A read was refused with 403. Either the credentials lack s3:GetObject, or the key is missing and the bucket
// policy lacks s3:ListBucket (S3 then hides a missing key behind 403). The message names the bucket and key, never
// credentials.
export class BlobStoreAccessError extends Error {
  readonly key: string;
  constructor(bucket: string, key: string, cause: unknown) {
    super(
      `access denied reading ${key} from bucket ${bucket}: the credentials need s3:GetObject on the objects and ` +
        's3:ListBucket on the bucket (without ListBucket a missing key is reported as 403, not 404)',
      { cause },
    );
    this.name = 'BlobStoreAccessError';
    this.key = key;
  }
}

// The bucket returned no object version while S3_VERSIONING=required: it is unversioned or versioning is suspended.
export class BlobStoreVersioningError extends Error {
  readonly key: string;
  constructor(bucket: string, key: string) {
    super(
      `bucket ${bucket} returned no object version for ${key}: enable bucket versioning (required for evidence, ` +
        'ADR-0013) or, for a store without versioning, set S3_VERSIONING=off',
    );
    this.name = 'BlobStoreVersioningError';
    this.key = key;
  }
}

function httpStatus(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
}

// S3 answers a request for a key whose current version is a delete marker with 405 and this header.
function isDeleteMarkerAnswer(error: unknown): boolean {
  const response = (error as { $response?: { headers?: Record<string, string | undefined> } } | null)?.$response;
  return httpStatus(error) === 405 && response?.headers?.['x-amz-delete-marker'] === 'true';
}

function errorName(error: unknown): string | undefined {
  return (error as { name?: string } | null)?.name;
}

// The tag a retention delete puts on an object version (#2789). The bucket's lifecycle rule `crove-retention-expired` (docs/runbooks/provision-pilot.md) filters on
// this exact pair and expires the noncurrent version. Nothing a tenant sends can set it: a browser upload goes to staging/ through a presigned POST whose policy
// allows no tagging field, and the copy to the content address replaces the tags (TaggingDirective REPLACE) instead of inheriting them.
export const RETENTION_TAG_KEY = 'ludy-retention';
export const RETENTION_TAG_VALUE = 'expired';

// A missing object, not a missing bucket (which is a configuration error and must surface as such).
function isMissingObject(error: unknown): boolean {
  const name = errorName(error);
  return name === 'NoSuchKey' || name === 'NotFound' || name === 'NoSuchVersion' || (httpStatus(error) === 404 && name !== 'NoSuchBucket');
}

// A body's bytes, at most maxBytes of them (#1126): a larger declared length is refused before anything is read, and
// a body that runs past the cap (undeclared, or longer than declared) is cut off there.
async function cappedBytes(stream: ReadableStream<Uint8Array>, declared: number | undefined, key: string, maxBytes: number): Promise<Uint8Array> {
  if (declared !== undefined && declared > maxBytes) {
    await stream.cancel().catch(() => undefined);
    throw new BlobTooLargeError(key, maxBytes);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BlobTooLargeError(key, maxBytes);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

// RFC 6266 attachment with the UTF-8 filename.
function attachment(filename: string): string {
  return `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

interface Fetched {
  bytes: Uint8Array;
  versionId: string | undefined;
  retainUntil: Date | undefined;
  lastModified: Date | undefined;
}

export interface S3BlobStoreOptions {
  versioning?: S3Versioning | undefined;
  // The client that signs presigned URLs (for the public endpoint). Absent: no presigned transfers.
  presigner?: S3Client | undefined;
  // The client that signs read-only URLs for platforms that fetch media by URL (issue #2192). Set whether or not
  // presigned browser transfers are on, since it never signs a write. Absent: no fetch URLs.
  fetchSigner?: S3Client | undefined;
  // gcs when the endpoint is GCS interoperability: generations are tagged gcs: instead of s3:.
  flavor?: 's3' | 'gcs' | undefined;
  archiveLock?: ArchiveLock | undefined;
  now?: () => Date;
  // Where one-time operational warnings (such as a failed multipart abort) go.
  log?: ((message: string) => void) | undefined;
  // Per-chunk idle timeout when digestCurrent streams an object for verification (defaults to FETCH_VERIFY_TIMEOUT_MS).
  verifyIdleTimeoutMs?: number | undefined;
  // Total deadline of the read-back of a staged or unpinned object (defaults to its size at VERIFY_MIN_BYTES_PER_SECOND, at least FETCH_VERIFY_TIMEOUT_MS): the idle timeout alone lets a stream that trickles one chunk
  // per interval run for as long as it likes.
  verifyTotalTimeoutMs?: number | undefined;
}

// S3-compatible object storage (AWS S3, MinIO, Cloudflare R2, GCS interoperability). Shared by the API and the
// worker, so the roles can run as separate containers with no shared volume (External-tenant gate T7).
//
// Writes are create-only (If-None-Match: *, the S3 form of if-generation-match: 0): a key that already holds
// an object is never overwritten. Writing the same bytes again succeeds, which is how a re-uploaded file
// dedupes; different bytes raise BlobConflictError. Every write carries the sha256 of its bytes, which the
// server verifies; when a server does not confirm it, the store reads the object back and compares.
//
// Every write returns the object's version (ADR-0013): s3:<VersionId>, or gcs:<generation> on GCS. Evidence buckets
// must have versioning enabled; with S3_VERSIONING=required (the default) a write that comes back without a
// version fails, and with off the generation is content:<sha256>. Reads of a versioned generation request that
// exact version, so a later version written under the same key (by anyone with bucket access) is never read.
//
// The bucket policy must grant s3:ListBucket on the bucket as well as s3:GetObject, s3:GetObjectVersion,
// s3:PutObject and s3:DeleteObject on its objects, and s3:PutObjectTagging for retention deletes (#2789). Without ListBucket, S3 answers a read of a missing key with 403
// instead of 404, so the store cannot tell a missing blob from a permission problem; get then raises
// BlobStoreAccessError, not BlobNotFoundError. Evidence holds (issue #1009) also need s3:GetBucketObjectLockConfiguration
// on the bucket and s3:GetObjectRetention and s3:PutObjectRetention on its objects.
export class S3BlobStore implements BlobStore {
  private readonly client: S3Sender;
  private readonly bucket: string;
  private readonly versioning: S3Versioning;
  private readonly flavor: 's3' | 'gcs';
  private readonly archiveLock: ArchiveLock | undefined;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  private readonly verifyIdleTimeoutMs: number;
  private readonly verifyTotalTimeoutMs: number | undefined;
  readonly direct: DirectTransfers | undefined;
  readonly fetchUrls: FetchUrls | undefined;
  readonly holds: EvidenceHolds;

  constructor(client: S3Sender, bucket: string, options: S3BlobStoreOptions = {}) {
    const verifyIdleTimeoutMs = options.verifyIdleTimeoutMs ?? FETCH_VERIFY_TIMEOUT_MS;
    if (!Number.isFinite(verifyIdleTimeoutMs) || verifyIdleTimeoutMs <= 0) {
      throw new RangeError('verifyIdleTimeoutMs must be a positive finite number');
    }
    // setTimeout fires at once past 2^31 - 1 ms (about 24.8 days), so a larger total would abort the read immediately.
    if (options.verifyTotalTimeoutMs !== undefined && (!Number.isFinite(options.verifyTotalTimeoutMs) || options.verifyTotalTimeoutMs <= 0 || options.verifyTotalTimeoutMs > 2_147_483_647)) {
      throw new RangeError('verifyTotalTimeoutMs must be a positive finite number of at most 2147483647 ms');
    }
    this.client = client;
    this.bucket = bucket;
    this.versioning = options.versioning ?? 'required';
    this.flavor = options.flavor ?? 's3';
    this.archiveLock = options.archiveLock;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((message) => console.warn(`[s3-store] ${message}`));
    this.verifyIdleTimeoutMs = verifyIdleTimeoutMs;
    this.verifyTotalTimeoutMs = options.verifyTotalTimeoutMs;
    const presigner = options.presigner;
    this.direct = presigner
      ? {
          presignUpload: (key, maxBytes) => this.presignUpload(presigner, key, maxBytes),
          presignDownload: (ref, file) => this.presignDownload(presigner, ref, file),
          readStaged: (key, maxBytes) => this.readStaged(key, maxBytes),
          openStaged: (key, maxBytes) => this.openStaged(key, maxBytes),
        }
      : undefined;
    const fetchSigner = options.fetchSigner;
    this.fetchUrls = fetchSigner
      ? {
          presign: (ref, file, options) => this.presignFetch(fetchSigner, ref, file, options),
          canPinVersion: (ref) => this.pinned(ref.generation) !== null,
        }
      : undefined;
    this.holds = { available: () => this.holdsAvailable(), hold: (ref, retainUntil) => this.hold(ref, retainUntil) };
  }

  static connect(options: S3StoreOptions): S3BlobStore {
    const client = createS3Client(options);
    // Not on GCS: the SigV4 fields the signer produces have not been verified there, so transfers stream through the
    // kernel instead (ADR-0013). The signer is the client for the endpoint browsers and platforms reach.
    const signer = isGoogle(options.endpoint) ? undefined : options.publicEndpoint && options.publicEndpoint !== options.endpoint ? createS3Client(options, options.publicEndpoint) : client;
    // Browser transfers can be off (Cloudflare R2 has no POST policy uploads) while platforms still fetch media by a
    // signed read (#2192).
    const presigner = options.presign === false ? undefined : signer;
    // A platform fetches over the internet: a plain http endpoint or a private/loopback/link-local/internal host
    // (for example http://minio:9000 or https://127.0.0.1:9000 or https://minio.internal) cannot be reached by a
    // third-party platform (#2201). AWS (no endpoint) is public https.
    const signedFor = options.publicEndpoint || options.endpoint;
    const fetchSigner = options.platformFetchUrls === false || (signedFor && !isPublicPlatformUrl(signedFor)) ? undefined : signer;
    return new S3BlobStore(client, options.bucket, {
      versioning: options.versioning,
      presigner,
      fetchSigner,
      flavor: isGoogle(options.endpoint) ? 'gcs' : 's3',
      archiveLock: options.archiveLock,
    });
  }

  // The generation of the object a write created or found.
  private generation(key: string, versionId: string | undefined, sha256: string): string {
    // With versioning off the content address is the generation, whatever the server answers: Cloudflare R2 returns a
    // version id on every write but refuses it on reads (NotImplemented), so recording it would make the blob unreadable.
    if (this.versioning === 'off') return contentGeneration(sha256);
    // "null" is the version id of an object written while the bucket was unversioned or suspended.
    if (versionId && versionId !== 'null') return `${this.flavor}:${versionId}`;
    throw new BlobStoreVersioningError(this.bucket, key);
  }

  // The version a generation pins, or null to use the current object. With versioning off nothing is pinned, so rows an
  // earlier release recorded as s3:<id> on R2 still read (integrity rests on the sha256 check there, as for content:).
  private pinned(generation: string | null | undefined): string | null {
    return this.versioning === 'off' ? null : versionOf(generation);
  }

  // A streamed create-only write (see StagedWrite). The content address is the sha256 of the whole object, known only at the
  // end, so the pieces go to a multipart upload under a random staging key (parts of MULTIPART_PART_BYTES, each sent with its
  // own SHA-256 checksum, which S3 verifies; on GCS none is sent and digestCurrent() is the check, #5870), and commit() completes it, checks the stored size, and copies the object to
  // its org key (CopyObject, one request for the 2 GB the caps allow) before the staging key is deleted. A key that already
  // exists is accepted only if its bytes hash to the same sha256 (digestCurrent streams them), as put does. CopyObject has no
  // create-only condition, so two identical writes racing may each copy once: the same bytes, one more version. Memory is one
  // part, whatever the blob's size. Nothing is left on the staging key after commit or abort (best effort). A crash leaves an
  // incomplete multipart upload, which neither the daily staging sweep (ListObjectsV2 never lists incomplete uploads) nor
  // s3:AbortMultipartUpload reaches: the bucket's AbortIncompleteMultipartUpload lifecycle rule on staging/ is required
  // (docs/runbooks/provision-pilot.md), and so is the s3:AbortMultipartUpload permission for the cleanup above.
  async beginStagedWrite(directory: string): Promise<StagedWrite> {
    if (!/^(?:org|export|conversation|coworker|mail|tmp)\/[0-9a-f-]{36}$/.test(directory)) throw new Error('invalid storage directory');
    const staging = newStagingKey();
    const created = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: staging,
        ContentType: 'application/octet-stream',
        ...(this.flavor === 's3' ? { ChecksumAlgorithm: 'SHA256' as const } : {}),
      }),
    );
    const uploadId = created.UploadId;
    if (!uploadId) throw new Error(`multipart upload not started: ${staging}`);
    // The per-part checksums ride on the algorithm chosen at create: where none was (GCS, whose XML API takes only MD5 or CRC32C per part and lists only PartNumber and ETag in the complete body, #5870),
    // neither the part request nor the complete body carries one. The staged object is then verified by digestCurrent() after the copy, as for any part the server does not confirm.
    const partChecksums = this.flavor === 's3';
    const parts: Array<{ ETag: string; PartNumber: number; ChecksumSHA256?: string }> = [];
    const whole = createHash('sha256');
    const part = Buffer.allocUnsafe(MULTIPART_PART_BYTES);
    let partLength = 0;
    let size = 0;
    let completed = false;
    let aborted = false;
    let abortLogged = false;
    let allPartsConfirmed = true;
    const sendPart = async () => {
      const body = part.subarray(0, partLength);
      const checksum = createHash('sha256').update(body).digest('base64');
      const out = await this.client.send(
        new UploadPartCommand({
          Bucket: this.bucket,
          Key: staging,
          UploadId: uploadId,
          PartNumber: parts.length + 1,
          Body: body,
          ContentLength: body.byteLength,
          ...(partChecksums ? { ChecksumSHA256: checksum } : {}),
        }),
      );
      if (!out.ETag) throw new Error(`part ${parts.length + 1} was not acknowledged: ${staging}`);
      if (out.ChecksumSHA256 !== undefined && out.ChecksumSHA256 !== checksum) throw new Error(`part ${parts.length + 1} failed its sha256 check: ${staging}`);
      if (out.ChecksumSHA256 === undefined) allPartsConfirmed = false;
      parts.push({ ETag: out.ETag, PartNumber: parts.length + 1, ...(partChecksums ? { ChecksumSHA256: checksum } : {}) });
      partLength = 0;
    };
    const cleanup = async () => {
      if (!completed && !aborted) {
        try {
          await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: staging, UploadId: uploadId }));
          aborted = true;
        } catch (error) {
          if (!abortLogged) {
            abortLogged = true;
            const name = errorName(error) ?? 'Error';
            const status = httpStatus(error);
            try {
              this.log(
                `multipart upload abort failed for ${staging}: ${name}${status !== undefined ? ` (status ${status})` : ''}`,
              );
            } catch {
              // Never let a failing logger mask an underlying commit or abort error.
            }
          }
        }
      }
      await this.delete(staging).catch(() => undefined);
    };
    return {
      write: async (bytes) => {
        let at = 0;
        while (at < bytes.byteLength) {
          const take = Math.min(MULTIPART_PART_BYTES - partLength, bytes.byteLength - at);
          part.set(bytes.subarray(at, at + take), partLength);
          partLength += take;
          at += take;
          if (partLength === MULTIPART_PART_BYTES) await sendPart();
        }
        whole.update(bytes);
        size += bytes.byteLength;
      },
      commit: async (place, contentType) => {
        try {
          if (partLength > 0 || parts.length === 0) await sendPart();
          const completedOut = await this.client.send(
            new CompleteMultipartUploadCommand({ Bucket: this.bucket, Key: staging, UploadId: uploadId, MultipartUpload: { Parts: parts } }),
          );
          completed = true;
          const wholeDigest = whole.digest();
          const sha256 = wholeDigest.toString('hex');
          const wholeChecksum = wholeDigest.toString('base64');
          const key = place({ sha256, size });
          assertStorageKey(key);
          assertStagedKey(key, directory, sha256);
          // The object S3 holds is the size that was sent, or it is not recorded.
          const completedVersion =
            this.flavor === 's3' && this.versioning !== 'off' && completedOut.VersionId && completedOut.VersionId !== 'null'
              ? completedOut.VersionId
              : undefined;
          const head = await this.client.send(
            new HeadObjectCommand({
              Bucket: this.bucket,
              Key: staging,
              ...(completedVersion ? { VersionId: completedVersion } : {}),
            }),
          );
          if (head.ContentLength !== size) throw new Error(`staged object has ${head.ContentLength} bytes, ${size} were written: ${staging}`);
          let existingLastModified: Date | undefined;
          let hasExisting = false;
          try {
            const currentHead = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
            hasExisting = true;
            existingLastModified = currentHead.LastModified;
          } catch (error) {
            if (!isMissingObject(error)) throw error;
          }
          let existed = false;
          if (hasExisting) {
            let current: { sha256: string; versionId: string | undefined } | null = null;
            try {
              current = await this.digestCurrent(key, size, undefined, undefined, this.stagedVerifyDeadlineMs(size));
            } catch (error) {
              if (!(error instanceof BlobNotFoundError)) throw error;
            }
            if (current !== null) {
              if (current.sha256 !== sha256) throw new BlobConflictError(key);
              if (!this.isStaleOrgDedupe(key, existingLastModified)) {
                return { key, generation: this.generation(key, current.versionId, sha256), sha256, size, created: false };
              }
              existed = true;
            }
          }
          const sourceVersion =
            this.flavor === 's3' && this.versioning !== 'off'
              ? (completedVersion ?? (head.VersionId && head.VersionId !== 'null' ? head.VersionId : undefined))
              : undefined;
          const sourceETag = head.ETag ?? completedOut.ETag;
          const copied = await this.client.send(
            new CopyObjectCommand({
              Bucket: this.bucket,
              Key: key,
              CopySource: sourceVersion ? `${this.bucket}/${staging}?versionId=${encodeURIComponent(sourceVersion)}` : `${this.bucket}/${staging}`,
              ...(sourceETag ? { CopySourceIfMatch: sourceETag } : {}),
              // The copy's own checksum is asked for only where it is known to be taken: AWS S3 and compatible stores with versioning. GCS interoperability may reject the S3 checksum headers, and
              // Cloudflare R2 (versioning off) lists x-amz-checksum-algorithm on CopyObject as not implemented, so a refusal there would fail every upload after its bytes were sent (#5814). Where
              // it is not asked for, no copy checksum comes back and digestCurrent() below reads the object back and hashes it.
              ...(this.flavor === 's3' && this.versioning !== 'off' ? { ChecksumAlgorithm: 'SHA256' as const } : {}),
              ContentType: contentType || 'application/octet-stream',
              MetadataDirective: 'REPLACE',
              // No tags carried over from the staging object: the retention tag is set only by delete(). Sent only where tagging exists (S3 and compatible stores with versioning):
              // R2 (versioning off) and GCS interoperability do not take the header, and they never get the tag either.
              ...(this.flavor === 's3' && this.versioning !== 'off' ? { TaggingDirective: 'REPLACE' as const } : {}),
            }),
          );
          const copiedVersion =
            this.versioning === 'off' ? undefined : copied.VersionId && copied.VersionId !== 'null' ? copied.VersionId : undefined;
          const rawCopyChecksum = copied.CopyObjectResult?.ChecksumSHA256;
          const copyChecksumType = copied.CopyObjectResult?.ChecksumType;
          // Accept a server-reported copy checksum only as a pure 44-char base64 SHA-256 (not COMPOSITE / -<partCount>).
          const copyChecksum =
            (copyChecksumType === undefined || copyChecksumType === 'FULL_OBJECT') &&
            rawCopyChecksum !== undefined &&
            /^[A-Za-z0-9+/]{43}=$/.test(rawCopyChecksum)
              ? rawCopyChecksum
              : undefined;
          if (copyChecksum !== undefined && copyChecksum !== wholeChecksum) {
            if (!existed) await this.delete(key).catch(() => undefined);
            throw new Error(`stored blob failed its sha256 check: ${key}`);
          }
          // For content-addressed keys, CopyObject has no create-only precondition, so never delete on transient/unverified errors
          // (network, 500, timeout, BlobStoreVersioningError): a concurrent writer may hold the same key. Delete only on proven
          // byte/size mismatches or for non-content-addressed random keys, and never delete a pre-existing deduped object (existed).
          const deleteOnFailure = !existed && !isContentAddressedKey(key);
          let landed;
          try {
            landed = await this.client.send(
              new HeadObjectCommand({
                Bucket: this.bucket,
                Key: key,
                ...(copiedVersion ? { VersionId: copiedVersion } : {}),
              }),
            );
          } catch (error) {
            if (deleteOnFailure) await this.delete(key).catch(() => undefined);
            throw error;
          }
          if (landed.ContentLength !== size) {
            if (!existed) await this.delete(key).catch(() => undefined);
            throw new Error(`stored blob has ${landed.ContentLength} bytes, ${size} were written: ${key}`);
          }
          const landedVersion =
            this.versioning === 'off' ? undefined : landed.VersionId && landed.VersionId !== 'null' ? landed.VersionId : undefined;
          let finalVersion = copiedVersion ?? landedVersion;
          const fullCopyConfirmed = copyChecksum === wholeChecksum && (allPartsConfirmed || copyChecksumType === 'FULL_OBJECT');
          if (!fullCopyConfirmed) {
            let verified: { sha256: string; versionId: string | undefined };
            try {
              verified = await this.digestCurrent(key, size, undefined, finalVersion, this.stagedVerifyDeadlineMs(size));
            } catch (error) {
              if (deleteOnFailure || (!existed && error instanceof BlobTooLargeError)) await this.delete(key).catch(() => undefined);
              throw error;
            }
            if (verified.sha256 !== sha256) {
              if (!existed) await this.delete(key).catch(() => undefined);
              throw new Error(`stored blob failed its sha256 check: ${key}`);
            }
            finalVersion = finalVersion ?? verified.versionId;
          }
          try {
            return { key, generation: this.generation(key, finalVersion, sha256), sha256, size, created: !existed };
          } catch (error) {
            if (deleteOnFailure) await this.delete(key).catch(() => undefined);
            throw error;
          }
        } finally {
          await cleanup();
        }
      },
      abort: cleanup,
    };
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<string> {
    assertStorageKey(key);
    const digest = createHash('sha256').update(bytes).digest();
    const sha256 = digest.toString('hex');
    assertContentAddress(key, sha256);
    const checksum = digest.toString('base64');
    // A part of a year's archive package is locked until its retention ends (archiveLock); everything else follows
    // the bucket's defaults.
    const retainUntil = this.archiveLock && key.startsWith('archive/') ? new Date(this.now().getTime() + this.archiveLock.retentionDays * 86_400_000) : null;
    const lock = this.archiveLock && retainUntil ? { ObjectLockMode: this.archiveLock.mode, ObjectLockRetainUntilDate: retainUntil } : {};

    let retriedMissing = false;
    for (let attempt = 1; ; attempt++) {
      let confirmed: string | undefined;
      let versionId: string | undefined;
      try {
        const out = await this.client.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Body: bytes,
            ContentType: contentType || 'application/octet-stream',
            ContentLength: bytes.byteLength,
            ChecksumSHA256: checksum,
            IfNoneMatch: '*',
            ...lock,
          }),
        );
        confirmed = out.ChecksumSHA256;
        versionId = out.VersionId;
      } catch (error) {
        const status = httpStatus(error);
        // The key already holds an object: accept it only if it has exactly these bytes, and record the version
        // that holds them. If it was deleted between the 412 and the read-back, write it once more.
        if (status === 412) {
          let staleOrg = false;
          try {
            const current = await this.fetch(key);
            if (sha256Hex(current.bytes) !== sha256) throw new BlobConflictError(key);
            // An archive part stored before the lock was configured (a failed build retried) gets it now, on the
            // version that holds the bytes; a longer retention it already has is kept.
            if (this.archiveLock && retainUntil && !(current.retainUntil && current.retainUntil >= retainUntil)) {
              await this.client.send(
                new PutObjectRetentionCommand({
                  Bucket: this.bucket,
                  Key: key,
                  ...(current.versionId ? { VersionId: current.versionId } : {}),
                  Retention: { Mode: this.archiveLock.mode, RetainUntilDate: retainUntil },
                }),
              );
            }
            staleOrg = this.isStaleOrgDedupe(key, current.lastModified);
            if (!staleOrg) return this.generation(key, current.versionId, sha256);
          } catch (readError) {
            if (!(readError instanceof BlobNotFoundError)) throw readError;
            // Vanished twice: the key is being written and deleted concurrently. That is not a missing blob.
            if (retriedMissing) throw new Error(`object changed concurrently while it was written: ${key}`, { cause: readError });
            retriedMissing = true;
            continue;
          }
          const refreshed = await this.client.send(
            new PutObjectCommand({
              Bucket: this.bucket,
              Key: key,
              Body: bytes,
              ContentType: contentType || 'application/octet-stream',
              ContentLength: bytes.byteLength,
              ChecksumSHA256: checksum,
              ...lock,
            }),
          );
          return this.finishPut(key, sha256, checksum, refreshed.ChecksumSHA256, refreshed.VersionId, true);
        }
        // Another conditional write to the same key is in flight; retry so one of them wins.
        if (status === 409 && attempt < CONFLICT_RETRIES) {
          await sleep(100 * attempt);
          continue;
        }
        throw error;
      }
      return this.finishPut(key, sha256, checksum, confirmed, versionId);
    }
  }

  private isStaleOrgDedupe(key: string, lastModified: Date | undefined): boolean {
    return (key.startsWith('org/') || key.startsWith('coworker/') || key.startsWith('mail/')) && lastModified !== undefined && this.now().getTime() - lastModified.getTime() >= ORG_DEDUPE_REFRESH_MS;
  }

  private async finishPut(
    key: string,
    sha256: string,
    checksum: string,
    confirmed: string | undefined,
    versionId: string | undefined,
    preserveExisting = false,
  ): Promise<string> {
    if (confirmed === checksum) return this.generation(key, versionId, sha256);
    // The server did not confirm the checksum (or confirmed another one): verify what it stored.
    if (confirmed === undefined) {
      const stored = await this.fetch(key, this.versioning === 'off' ? undefined : versionId);
      if (sha256Hex(stored.bytes) === sha256) return this.generation(key, versionId ?? stored.versionId, sha256);
    }
    if (!preserveExisting) await this.delete(key);
    throw new Error(`stored blob failed its sha256 check: ${key}`);
  }

  // maxBytes: a larger object is refused (BlobTooLargeError) by its declared length, or while it streams, never read
  // past the cap.
  private async fetch(key: string, versionId?: string | null, maxBytes?: number): Promise<Fetched> {
    assertStorageKey(key);
    assertReadCap(maxBytes);
    try {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(versionId ? { VersionId: versionId } : {}) }));
      if (!out.Body) throw new BlobNotFoundError(key);
      const bytes = maxBytes === undefined ? await out.Body.transformToByteArray() : await cappedBytes(out.Body.transformToWebStream(), out.ContentLength, key, maxBytes);
      return { bytes, versionId: out.VersionId, retainUntil: out.ObjectLockRetainUntilDate, lastModified: out.LastModified };
    } catch (error) {
      if (error instanceof BlobNotFoundError || error instanceof BlobTooLargeError) throw error;
      if (isMissingObject(error)) throw new BlobNotFoundError(key);
      if (httpStatus(error) === 403) throw new BlobStoreAccessError(this.bucket, key, error);
      throw error;
    }
  }

  // A versioned generation reads exactly that version; a missing version is a missing blob, never the current one.
  async get(key: string, generation?: string | null, maxBytes?: number): Promise<Uint8Array> {
    return (await this.fetch(key, this.pinned(generation), maxBytes)).bytes;
  }

  // Streams a stored object (pinned to its recorded version when versioned) without buffering it whole in memory (#414).
  // Calling close() or iterator.return() before the first next() immediately cancels the S3 body stream to avoid socket leaks.
  async open(key: string, generation?: string | null, maxBytes?: number): Promise<BlobStream> {
    assertStorageKey(key);
    assertReadCap(maxBytes);
    const versionId = this.pinned(generation);
    let out;
    try {
      out = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(versionId ? { VersionId: versionId } : {}) }),
      );
    } catch (error) {
      if (isMissingObject(error)) throw new BlobNotFoundError(key);
      if (httpStatus(error) === 403) throw new BlobStoreAccessError(this.bucket, key, error);
      throw error;
    }
    if (!out.Body) throw new BlobNotFoundError(key);
    const stream = out.Body.transformToWebStream();
    if (maxBytes !== undefined && out.ContentLength !== undefined && out.ContentLength > maxBytes) {
      await stream.cancel().catch(() => undefined);
      throw new BlobTooLargeError(key, maxBytes);
    }
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let closed = false;
    const closeStream = async () => {
      if (closed) return;
      closed = true;
      if (reader) {
        await reader.cancel().catch(() => undefined);
      } else {
        await stream.cancel().catch(() => undefined);
      }
    };
    const chunks: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        let seen = 0;
        return {
          async next() {
            if (closed) return { done: true as const, value: undefined };
            if (!reader) reader = stream.getReader();
            try {
              const { done, value } = await reader.read();
              if (done) {
                await closeStream();
                return { done: true as const, value: undefined };
              }
              seen += value.byteLength;
              if (maxBytes !== undefined && seen > maxBytes) {
                await closeStream();
                throw new BlobTooLargeError(key, maxBytes);
              }
              return { done: false as const, value };
            } catch (error) {
              await closeStream();
              throw error;
            }
          },
          async return() {
            await closeStream();
            return { done: true as const, value: undefined };
          },
        };
      },
    };
    return { ...(out.ContentLength !== undefined ? { size: out.ContentLength } : {}), chunks, close: closeStream };
  }

  // Reads a byte slice [start, end] (inclusive) via S3 GetObject with Range header.
  async getRange(key: string, start: number, end: number, generation?: string | null, maxBytes?: number): Promise<Uint8Array> {
    assertStorageKey(key);
    assertReadCap(maxBytes);
    assertRange(start, end);
    const versionId = this.pinned(generation);
    const length = end - start + 1;
    if (maxBytes !== undefined && length > maxBytes) {
      throw new BlobTooLargeError(key, maxBytes);
    }
    try {
      const out = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Range: `bytes=${start}-${end}`,
          ...(versionId ? { VersionId: versionId } : {}),
        }),
      );
      if (!out.Body) throw new BlobNotFoundError(key);
      const bytes = maxBytes === undefined
        ? await out.Body.transformToByteArray()
        : await cappedBytes(out.Body.transformToWebStream(), out.ContentLength, key, maxBytes);
      return bytes;
    } catch (error) {
      if (error instanceof BlobNotFoundError || error instanceof BlobTooLargeError) throw error;
      if (isMissingObject(error)) throw new BlobNotFoundError(key);
      if (httpStatus(error) === 403) throw new BlobStoreAccessError(this.bucket, key, error);
      throw error;
    }
  }

  private shouldTagOnDelete(options?: BlobDeleteOptions): boolean {
    return options?.retention === 'expire' && this.flavor === 's3' && this.versioning !== 'off';
  }

  private async tagForExpiry(key: string): Promise<string | undefined> {
    try {
      const out = await this.client.send(
        new PutObjectTaggingCommand({ Bucket: this.bucket, Key: key, Tagging: { TagSet: [{ Key: RETENTION_TAG_KEY, Value: RETENTION_TAG_VALUE }] } }),
      );
      return out.VersionId;
    } catch (error) {
      // Nothing current to tag: absent, or already behind a delete marker (S3 answers 405 with x-amz-delete-marker: true), so what was there was tagged by the delete before it.
      // A bare 405 is not that: a store that does not support tagging answers it for a live object, and deleting then would leave the version untagged for good.
      if (!isMissingObject(error) && !isDeleteMarkerAnswer(error)) throw error;
      return undefined;
    }
  }

  private async deleteObject(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (error) {
      if (!isMissingObject(error)) throw error;
    }
  }

  async delete(key: string, options?: BlobDeleteOptions): Promise<void> {
    assertStorageKey(key);
    // Retention delete (#2789): on a versioned S3 bucket the delete only adds a marker and the version stays. The tag goes on that version first (a tag belongs to a
    // version and stays with it when it turns noncurrent), and the bucket's lifecycle rule on the tag expires it. The key and value are constants, never tenant data.
    // No tag, no delete: any failure but a missing object (or a delete marker) stops here, and the retention job retries the file on its next run. A tag can stay on a version
    // that is still current when the delete then fails: harmless, the rule only expires noncurrent versions. GCS and S3_VERSIONING=off delete without a tag on purpose (a stalled
    // retention job would keep the original readable, which is worse); the runbook says what the operator does there.
    if (this.shouldTagOnDelete(options)) {
      await this.tagForExpiry(key);
    }
    await this.deleteObject(key);
  }

  async deleteIfUnmodifiedBefore(key: string, before: Date, options?: BlobDeleteOptions): Promise<boolean> {
    assertStorageKey(key);
    let lastModified: Date | undefined;
    let headVersionId: string | undefined;
    try {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      lastModified = head.LastModified;
      headVersionId = head.VersionId;
    } catch (error) {
      if (isMissingObject(error)) return false;
      if (httpStatus(error) === 403) throw new BlobStoreAccessError(this.bucket, key, error);
      throw error;
    }
    // Fail closed when the store omits LastModified so unversioned/broken responses cannot trigger deletion.
    if (lastModified === undefined || lastModified.getTime() >= before.getTime()) return false;
    if (this.shouldTagOnDelete(options)) {
      if (!headVersionId) return false;
      const taggedVersion = await this.tagForExpiry(key);
      if (!taggedVersion || taggedVersion !== headVersionId) {
        if (taggedVersion && taggedVersion !== headVersionId) {
          // Best-effort clear of the expiry tag placed on the newer concurrent version using existing s3:PutObjectTagging.
          await this.client
            .send(new PutObjectTaggingCommand({ Bucket: this.bucket, Key: key, Tagging: { TagSet: [] } }))
            .catch(() => undefined);
        }
        return false;
      }
    }
    await this.deleteObject(key);
    return true;
  }

  // Object Lock on the bucket is what makes per-object retention possible; without it S3 refuses every retention call.
  // GCS interoperability has no Object Lock API (its retention is a bucket policy), so it never holds.
  private async holdsAvailable(): Promise<boolean> {
    if (this.flavor === 'gcs') return false;
    try {
      const out = await this.client.send(new GetObjectLockConfigurationCommand({ Bucket: this.bucket }));
      return out.ObjectLockConfiguration?.ObjectLockEnabled === 'Enabled';
    } catch (error) {
      // S3 and MinIO answer a bucket without Object Lock with ObjectLockConfigurationNotFoundError (404).
      if (errorName(error) === 'ObjectLockConfigurationNotFoundError' || (httpStatus(error) === 404 && errorName(error) !== 'NoSuchBucket')) return false;
      throw error;
    }
  }

  // Needs s3:GetObjectRetention and s3:PutObjectRetention on org/ objects (and s3:GetBucketObjectLockConfiguration for
  // the check above), never s3:BypassGovernanceRetention: the store can lengthen a hold, never shorten or lift one.
  private async hold(ref: BlobRef, retainUntil: Date): Promise<Date> {
    assertStorageKey(ref.key);
    if (!ref.key.startsWith('org/')) throw new Error('only evidence files (org/ keys) are held');
    let versionId = this.pinned(ref.generation);
    if (!versionId) {
      // No pinned version (a row from before ADR-0013, or S3_VERSIONING=off): hold the current version, and only once
      // its bytes are the recorded ones, so a swapped object is never the one kept.
      const current = await this.fetch(ref.key);
      if (sha256Hex(current.bytes) !== ref.sha256) throw new BlobIntegrityError(ref);
      // The version just verified, even with versioning off: holds only run on an Object Lock bucket, which is always
      // versioned, so retention lands on exactly these bytes and never on a version written in between.
      versionId = current.versionId && current.versionId !== 'null' ? current.versionId : null;
    }
    const version = versionId ? { VersionId: versionId } : {};
    let existing: { mode: string | undefined; until: Date } | null = null;
    try {
      const out = await this.client.send(new GetObjectRetentionCommand({ Bucket: this.bucket, Key: ref.key, ...version }));
      if (out.Retention?.RetainUntilDate) existing = { mode: out.Retention.Mode, until: out.Retention.RetainUntilDate };
    } catch (error) {
      // A version without any retention yet.
      if (errorName(error) !== 'NoSuchObjectLockConfiguration') {
        if (isMissingObject(error)) throw new BlobNotFoundError(ref.key);
        throw error;
      }
    }
    // A hold at least as long stays as it is; a shorter COMPLIANCE one is lengthened in COMPLIANCE (S3 refuses a change
    // of mode on a locked version, and COMPLIANCE is the stronger of the two).
    if (existing && existing.until >= retainUntil) return existing.until;
    const mode = existing?.mode === 'COMPLIANCE' ? 'COMPLIANCE' : EVIDENCE_LOCK_MODE;
    try {
      await this.client.send(
        new PutObjectRetentionCommand({ Bucket: this.bucket, Key: ref.key, ...version, Retention: { Mode: mode, RetainUntilDate: retainUntil } }),
      );
    } catch (error) {
      if (isMissingObject(error)) throw new BlobNotFoundError(ref.key);
      throw error;
    }
    return retainUntil;
  }

  // Deletes abandoned staging objects (a grant begun and never completed, or bytes posted to a form again after its
  // claim) for buckets without a lifecycle rule on staging/. Lists staging/ page by page and deletes every staging
  // key last modified before `before`, looking at no more than `limit` keys per call; a key without a modification
  // time or outside the staging pattern is left alone. Needs s3:ListBucket and s3:DeleteObject, which the store
  // already requires. On a versioned bucket a delete leaves the object as a noncurrent version behind a delete
  // marker, which only a lifecycle rule (or the operator) removes: Crove holds no s3:DeleteObjectVersion, so it can
  // never delete a version of evidence.
  async sweepStaging(before: Date, limit: number): Promise<StagingSweep> {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('invalid sweep limit');
    const cutoff = before.getTime();
    let listed = 0;
    let deleted = 0;
    let token: string | undefined;
    for (;;) {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: 'staging/',
          MaxKeys: Math.min(LIST_PAGE, limit - listed),
          ...(token ? { ContinuationToken: token } : {}),
        }),
      );
      const contents = page.Contents ?? [];
      listed += contents.length;
      const stale = contents
        .filter((o) => o.Key !== undefined && isStagingKey(o.Key) && o.LastModified !== undefined && o.LastModified.getTime() < cutoff)
        .map((o) => o.Key as string);
      for (let i = 0; i < stale.length; i += SWEEP_DELETES_IN_FLIGHT) {
        await Promise.all(stale.slice(i, i + SWEEP_DELETES_IN_FLIGHT).map((k) => this.delete(k)));
      }
      deleted += stale.length;
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
      if (!token) return { deleted, more: false };
      // An empty page that still claims more is not progress; stop rather than loop.
      if (listed >= limit || contents.length === 0) return { deleted, more: true };
    }
  }

  // Lists inbound/, export/, tmp/ or org/ in key order (ListObjectsV2 with StartAfter), page after page until `limit` keys were
  // looked at. Keys outside the prefix's pattern, or without a modification time, are skipped but still move the
  // cursor. Needs s3:ListBucket, which the store already requires. Lists current objects only: on a versioned bucket a
  // deleted object's noncurrent versions are the lifecycle rule's job.
  async list(prefix: ListPrefix, after: string | null, limit: number): Promise<BlobListing> {
    assertListArgs(prefix, after, limit);
    const blobs: ListedBlob[] = [];
    let listed = 0;
    let last = after;
    let token: string | undefined;
    for (;;) {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          MaxKeys: Math.min(LIST_PAGE, limit - listed),
          ...(token ? { ContinuationToken: token } : last ? { StartAfter: last } : {}),
        }),
      );
      const contents = page.Contents ?? [];
      listed += contents.length;
      for (const o of contents) {
        if (o.Key === undefined) continue;
        last = o.Key;
        if (isListedKey(prefix, o.Key) && o.LastModified !== undefined) blobs.push({ key: o.Key, lastModified: o.LastModified });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
      if (!token) return { blobs, next: null };
      // An empty page that still claims more is not progress; hand the cursor back rather than loop.
      if (listed >= limit || contents.length === 0) return { blobs, next: last };
    }
  }

  // Presigned POST (not PUT): only a POST policy can bound the size (content-length-range). The policy pins the
  // exact staging key and the bucket and expires after UPLOAD_TTL_SECONDS.
  private async presignUpload(presigner: S3Client, key: string, maxBytes: number): Promise<PresignedUpload> {
    if (!isStagingKey(key)) throw new Error('invalid staging key');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('invalid upload size limit');
    const issued = Date.now();
    const { url, fields } = await createPresignedPost(presigner, {
      Bucket: this.bucket,
      Key: key,
      Conditions: [['content-length-range', 1, maxBytes]],
      Expires: UPLOAD_TTL_SECONDS,
    });
    return { url, fields, expiresAt: new Date(issued + UPLOAD_TTL_SECONDS * 1000), maxBytes };
  }

  private async presignDownload(presigner: S3Client, ref: BlobRef, file: { filename: string; contentType: string }): Promise<string | null> {
    assertStorageKey(ref.key);
    const version = this.pinned(ref.generation);
    if (!version) return null;
    return getSignedUrl(
      presigner,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: ref.key,
        VersionId: version,
        ResponseContentDisposition: attachment(file.filename),
        ResponseContentType: file.contentType,
        ResponseCacheControl: 'private, no-store',
      }),
      { expiresIn: DOWNLOAD_TTL_SECONDS },
    );
  }

  // A GET a platform fetches the file from (issue #2192): short-lived, read-only, for org/ files only, whatever the
  // bucket's browser transfer setting. A reference pinned to a version is signed for that version, so the bytes cannot
  // change under it. An unpinned one (versioning off, a content: generation, a row from before ADR-0013) is streamed
  // through sha256 first and signed only when the bytes are the recorded ones; on a versioned bucket the version just
  // read is then pinned, and with versioning off (R2 refuses a version on reads) the 60 second URL is the whole window.
  private async presignFetch(signer: S3Client, ref: BlobRef, file: { filename: string; contentType: string }, options: { orgId: string; signal?: AbortSignal }): Promise<string> {
    const { orgId, signal: callerSignal } = options;
    assertStorageKey(ref.key);
    if (!ref.key.startsWith('org/')) throw new Error('only org files are signed for a platform');
    // Defense in depth (#2208): the caller names the org it signs for, and a key of another org is refused before any request.
    if (!ref.key.startsWith(`org/${orgId}/`)) throw new BlobWrongOrgError();
    let versionId = this.pinned(ref.generation);
    if (!versionId) {
      const read = await this.digestCurrent(
        ref.key,
        FETCH_VERIFY_MAX_BYTES,
        callerSignal,
        undefined,
        this.stagedVerifyDeadlineMs(FETCH_VERIFY_MAX_BYTES),
      );
      if (read.sha256 !== ref.sha256) throw new BlobIntegrityError(ref);
      if (this.versioning !== 'off' && read.versionId && read.versionId !== 'null') versionId = read.versionId;
    }
    const signedUrl = await getSignedUrl(
      signer,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: ref.key,
        ...(versionId ? { VersionId: versionId } : {}),
        ResponseContentDisposition: attachment(file.filename),
        ResponseContentType: file.contentType,
        ResponseCacheControl: 'private, no-store',
      }),
      { expiresIn: DOWNLOAD_TTL_SECONDS },
    );
    if (!isPublicPlatformUrl(signedUrl)) {
      throw new EgressError('blocked', 'signed platform media URL is not a public https address');
    }
    return signedUrl;
  }

  // How long the read-back of a staged or unpinned object of this size may take in all.
  private stagedVerifyDeadlineMs(size: number): number {
    // Capped at what setTimeout can hold (2^31 - 1 ms): past it the timer fires at once and the read would be aborted before it began.
    return this.verifyTotalTimeoutMs ?? Math.min(2_147_483_647, Math.max(FETCH_VERIFY_TIMEOUT_MS, Math.ceil(size / VERIFY_MIN_BYTES_PER_SECOND) * 1000));
  }

  // The sha256 of the object now under the key, streamed so it is never held whole, refusing one over maxBytes.
  // Aborts if the request or any read chunk stalls past `verifyIdleTimeoutMs`, if the whole read outlasts `totalMs` (a stream that trickles
  // one chunk per interval never stalls, #5815; both staged commits and unpinned platform fetches scale it via stagedVerifyDeadlineMs, #9818),
  // or if `callerSignal` aborts, so an active large stream is never cut at a fixed short deadline while a stall or a trickle still fails closed.
  private async digestCurrent(
    key: string,
    maxBytes: number,
    callerSignal?: AbortSignal,
    versionId?: string | null,
    totalMs: number = FETCH_VERIFY_TIMEOUT_MS,
  ): Promise<{ sha256: string; versionId: string | undefined }> {
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort(callerSignal.reason);
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resetIdle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), this.verifyIdleTimeoutMs);
      timer.unref?.();
    };
    resetIdle();
    const totalTimer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), totalMs);
    totalTimer.unref?.();
    try {
      let out;
      try {
        out = await this.client.send(
          new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(versionId ? { VersionId: versionId } : {}) }),
          { abortSignal: controller.signal },
        );
      } catch (error) {
        if (isMissingObject(error)) throw new BlobNotFoundError(key);
        if (httpStatus(error) === 403) throw new BlobStoreAccessError(this.bucket, key, error);
        throw error;
      }
      if (!out.Body) throw new BlobNotFoundError(key);
      const stream = out.Body.transformToWebStream();
      if (out.ContentLength !== undefined && out.ContentLength > maxBytes) {
        await stream.cancel().catch(() => undefined);
        throw new BlobTooLargeError(key, maxBytes);
      }
      const hash = createHash('sha256');
      let size = 0;
      const reader = stream.getReader();
      try {
        for (;;) {
          controller.signal.throwIfAborted();
          resetIdle();
          let onReadAbort: (() => void) | undefined;
          const step = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
            onReadAbort = () => reject(controller.signal.reason);
            controller.signal.addEventListener('abort', onReadAbort, { once: true });
            reader.read().then(resolve, reject);
          }).finally(() => {
            if (onReadAbort) controller.signal.removeEventListener('abort', onReadAbort);
          });
          if (step.done) break;
          size += step.value.byteLength;
          if (size > maxBytes) throw new BlobTooLargeError(key, maxBytes);
          hash.update(step.value);
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
      }
      return { sha256: hash.digest('hex'), versionId: out.VersionId };
    } finally {
      clearTimeout(timer);
      clearTimeout(totalTimer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  // A staged object as a stream of its pieces: the declared length above maxBytes is refused before a byte is read, and a body
  // that passes maxBytes while it streams stops with the same error. Nothing is held beyond the piece in hand.
  private async openStaged(key: string, maxBytes: number): Promise<{ size: number; chunks: AsyncIterable<Uint8Array> }> {
    if (!isStagingKey(key)) throw new Error('invalid staging key');
    assertReadCap(maxBytes);
    let out;
    try {
      out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (error) {
      if (isMissingObject(error)) throw new BlobNotFoundError(key);
      if (httpStatus(error) === 403) throw new BlobStoreAccessError(this.bucket, key, error);
      throw error;
    }
    if (!out.Body) throw new BlobNotFoundError(key);
    const stream = out.Body.transformToWebStream();
    // A staged object always declares its length; one that does not is refused, and its body closed rather than left open.
    if (out.ContentLength === undefined) {
      await stream.cancel().catch(() => undefined);
      throw new Error(`staged object declares no length: ${key}`);
    }
    if (out.ContentLength > maxBytes) {
      await stream.cancel().catch(() => undefined);
      throw new BlobTooLargeError(key, maxBytes);
    }
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let closed = false;
    const closeStream = async () => {
      if (closed) return;
      closed = true;
      if (reader) {
        await reader.cancel().catch(() => undefined);
      } else {
        await stream.cancel().catch(() => undefined);
      }
    };
    const chunks: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        let size = 0;
        return {
          async next() {
            if (closed) return { done: true as const, value: undefined };
            if (!reader) reader = stream.getReader();
            try {
              const { done, value } = await reader.read();
              if (done) {
                await closeStream();
                return { done: true as const, value: undefined };
              }
              size += value.byteLength;
              if (size > maxBytes) {
                await closeStream();
                throw new BlobTooLargeError(key, maxBytes);
              }
              return { done: false as const, value };
            } catch (error) {
              await closeStream();
              throw error;
            }
          },
          async return() {
            await closeStream();
            return { done: true as const, value: undefined };
          },
        };
      },
    };
    return { size: out.ContentLength, chunks };
  }

  // Streams the staged object through sha256 and a byte count, and stops reading as soon as it passes maxBytes.
  private async readStaged(key: string, maxBytes: number): Promise<{ bytes: Uint8Array; sha256: string }> {
    if (!isStagingKey(key)) throw new Error('invalid staging key');
    // A cap the comparisons below cannot hold would read the staged object whole (#1189).
    assertReadCap(maxBytes);
    let out;
    try {
      out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (error) {
      if (isMissingObject(error)) throw new BlobNotFoundError(key);
      if (httpStatus(error) === 403) throw new BlobStoreAccessError(this.bucket, key, error);
      throw error;
    }
    if (!out.Body) throw new BlobNotFoundError(key);
    const stream = out.Body.transformToWebStream();
    if (out.ContentLength !== undefined && out.ContentLength > maxBytes) {
      await stream.cancel().catch(() => undefined);
      throw new BlobTooLargeError(key, maxBytes);
    }
    const hash = createHash('sha256');
    // One buffer of the declared length (or of the cap when none is declared), filled in place, so the body is held
    // once; never more than maxBytes.
    let buffer = new Uint8Array(out.ContentLength ?? Math.min(maxBytes, 1024 * 1024));
    let size = 0;
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BlobTooLargeError(key, maxBytes);
      }
      if (size + value.byteLength > buffer.byteLength) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(buffer.byteLength * 2, size + value.byteLength)));
        grown.set(buffer.subarray(0, size));
        buffer = grown;
      }
      hash.update(value);
      buffer.set(value, size);
      size += value.byteLength;
    }
    return { bytes: size === buffer.byteLength ? buffer : buffer.slice(0, size), sha256: hash.digest('hex') };
  }
}
