// SPDX-License-Identifier: AGPL-3.0-only
// Keyless Google Play Internal Testing track uploader for Ludy Mobile (#14151).
// Zero external dependencies (Node built-ins only), strictly restricted to package `vn.ludy.app`
// and the `internal` testing track. Supports `--dry-run` for secret-free CI verification and
// `--download-only` to fetch and verify the EAS `.aab` before WIF token minting.
import { createWriteStream, readFileSync, rmSync, statSync } from 'node:fs';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

export const EXPECTED_PACKAGE_NAME = 'vn.ludy.app';
export const ALLOWED_TRACK = 'internal';
export const ALLOWED_RELEASE_STATUSES = Object.freeze(['draft', 'completed']);
export const ALLOWED_ARTIFACT_HOSTS = Object.freeze(['storage.googleapis.com', 'expo.dev']);

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EDIT_ID_RE = /^[A-Za-z0-9_-]+$/;
const VERSION_CODE_RE = /^[1-9]\d*$/;
const IP_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PLAY_ERROR_STATUS_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ALLOWED_ERROR_CONTENT_TYPE_RE = /^(?:application\/json|application\/[\w.+-]*\+json|text\/plain)(?:;|$)/i;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 200;
const EXPO_SUBDOMAIN_SUFFIX = '.expo.dev';

/**
 * Reject ASCII control characters (0x00-0x1f and 0x7f) without regex control-range lint hits.
 * @param {string} value
 * @returns {boolean}
 */
function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export const MIN_AAB_BYTES = 1024;
export const MAX_AAB_BYTES = 250 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const JSON_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 300_000;

const PLAY_API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
const PLAY_UPLOAD_BASE = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3';

/**
 * Validate that a value is a canonical UUID string.
 * @param {string | undefined} raw
 * @param {string} [label]
 * @returns {string}
 */
export function validateUuid(raw, label = 'eas_build_id') {
  const value = (raw ?? '').trim();
  if (!UUID_RE.test(value)) {
    throw new Error(`${label} must be a valid UUID`);
  }
  return value.toLowerCase();
}

/**
 * Enforce the `internal` testing track only.
 * @param {string | undefined} raw
 * @returns {'internal'}
 */
export function validateTrack(raw) {
  const value = (raw ?? '').trim();
  if (value !== ALLOWED_TRACK) {
    throw new Error(`track must be "${ALLOWED_TRACK}" (received "${value || 'empty'}")`);
  }
  return ALLOWED_TRACK;
}

/**
 * Validate the Play release status (`draft` or `completed`).
 * @param {string | undefined} raw
 * @returns {'draft' | 'completed'}
 */
export function validateReleaseStatus(raw) {
  const value = (raw ?? '').trim();
  if (value === 'draft' || value === 'completed') {
    return value;
  }
  throw new Error(`release status must be "draft" or "completed" (received "${value || 'empty'}")`);
}

/**
 * Validate the optional Play release label.
 * @param {string | undefined} raw
 * @returns {string | undefined}
 */
export function validateReleaseName(raw) {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === '') return undefined;
  if (value.length > 50) {
    throw new Error('release_name must be 50 characters or fewer');
  }
  if (hasControlChar(value)) {
    throw new Error('release_name must not contain control characters');
  }
  return value;
}

/**
 * Check whether a normalized hostname matches the strict EAS artifact host allowlist.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isAllowedArtifactHost(hostname) {
  const host = hostname.toLowerCase();
  if (
    host === '' ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..') ||
    host.includes('[') ||
    host.includes(']') ||
    IP_LITERAL_RE.test(host)
  ) {
    return false;
  }
  if (host === 'storage.googleapis.com' || host === 'expo.dev') {
    return true;
  }
  return host.length > EXPO_SUBDOMAIN_SUFFIX.length && host.endsWith(EXPO_SUBDOMAIN_SUFFIX);
}

/**
 * Validate an HTTPS EAS artifact download URL against SSRF and host-allowlist guards.
 * @param {string | undefined} raw
 * @returns {URL}
 */
export function validateArtifactUrl(raw) {
  const value = (raw ?? '').trim();
  if (value === '') {
    throw new Error('artifact buildUrl is missing');
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('artifact buildUrl is not a valid URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('artifact buildUrl must use https:');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('artifact buildUrl must not contain credentials');
  }
  if (parsed.port !== '') {
    throw new Error('artifact buildUrl must use the default HTTPS port');
  }
  if (parsed.hash !== '') {
    throw new Error('artifact buildUrl must not contain a fragment');
  }
  if (!isAllowedArtifactHost(parsed.hostname)) {
    throw new Error(`artifact host "${parsed.hostname}" is not in the EAS allowlist`);
  }
  return parsed;
}

/**
 * Strip query string and fragment before logging any artifact URL.
 * @param {URL} url
 * @returns {string}
 */
export function redactUrl(url) {
  return `${url.origin}${url.pathname}`;
}

/**
 * Validate JSON output from `eas build:view <id> --json`.
 * @param {unknown} metadata
 * @param {{ expectedBuildId: string; expectedProjectId?: string | undefined }} opts
 * @returns {{ buildId: string; artifactUrl: URL; appVersion?: string | undefined }}
 */
export function validateEasBuildMetadata(metadata, opts) {
  const expectedBuildId = validateUuid(opts.expectedBuildId, 'expectedBuildId');
  const expectedProjectId =
    opts.expectedProjectId !== undefined && opts.expectedProjectId.trim() !== ''
      ? validateUuid(opts.expectedProjectId, 'expectedProjectId')
      : undefined;

  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    throw new Error('EAS build metadata must be a JSON object');
  }
  const rec = /** @type {Record<string, unknown>} */ (metadata);
  const actualId = typeof rec['id'] === 'string' ? rec['id'].trim().toLowerCase() : '';
  if (!UUID_RE.test(actualId) || actualId !== expectedBuildId) {
    throw new Error('EAS build metadata id does not match requested eas_build_id');
  }
  const platform = typeof rec['platform'] === 'string' ? rec['platform'].trim().toUpperCase() : '';
  if (platform !== 'ANDROID') {
    throw new Error(`EAS build platform must be ANDROID (received "${platform || 'unknown'}")`);
  }
  const status = typeof rec['status'] === 'string' ? rec['status'].trim().toUpperCase() : '';
  if (status !== 'FINISHED') {
    throw new Error(`EAS build status must be FINISHED (received "${status || 'unknown'}")`);
  }

  const appObj = typeof rec['app'] === 'object' && rec['app'] !== null ? /** @type {Record<string, unknown>} */ (rec['app']) : undefined;
  const rawProjectId = typeof appObj?.['id'] === 'string' ? appObj['id'].trim().toLowerCase() : undefined;
  if (expectedProjectId !== undefined) {
    if (!rawProjectId || !UUID_RE.test(rawProjectId) || rawProjectId !== expectedProjectId) {
      throw new Error('EAS build app.id does not match EXPO_PUBLIC_EAS_PROJECT_ID');
    }
  }

  const buildProfile = typeof rec['buildProfile'] === 'string' ? rec['buildProfile'].trim() : '';
  if (buildProfile !== 'production') {
    throw new Error(`EAS build buildProfile must be production (received "${buildProfile || 'unknown'}")`);
  }
  const distribution = typeof rec['distribution'] === 'string' ? rec['distribution'].trim().toUpperCase() : '';
  if (distribution !== 'STORE') {
    throw new Error(`EAS build distribution must be STORE (received "${distribution || 'unknown'}")`);
  }

  const artifacts = typeof rec['artifacts'] === 'object' && rec['artifacts'] !== null ? /** @type {Record<string, unknown>} */ (rec['artifacts']) : undefined;
  const rawUrl =
    typeof artifacts?.['buildUrl'] === 'string'
      ? artifacts['buildUrl']
      : typeof artifacts?.['applicationArchiveUrl'] === 'string'
        ? artifacts['applicationArchiveUrl']
        : undefined;
  const artifactUrl = validateArtifactUrl(rawUrl);

  const appVersion = typeof rec['appVersion'] === 'string' ? rec['appVersion'].trim() : undefined;
  return appVersion ? { buildId: actualId, artifactUrl, appVersion } : { buildId: actualId, artifactUrl };
}

// --- Minimal protobuf wire reader for aapt2 Resources.proto XmlNode / XmlElement / XmlAttribute ---

/**
 * Read an unsigned protobuf varint as a safe JS number (rejects values > 2^32 - 1).
 * @param {Buffer} buf
 * @param {number} offset
 * @param {number} end
 * @returns {{ value: number; next: number }}
 */
function readVarint32(buf, offset, end) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < end) {
    const byte = buf.readUInt8(pos);
    pos += 1;
    if (shift >= 35) {
      throw new Error('protobuf varint overflow in AndroidManifest.xml');
    }
    const low = byte & 0x7f;
    if (shift === 28 && low > 0x0f) {
      throw new Error('protobuf varint exceeds uint32 in AndroidManifest.xml');
    }
    result = (result | (low << shift)) >>> 0;
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos };
    }
    shift += 7;
  }
  throw new Error('truncated protobuf varint in AndroidManifest.xml');
}

/**
 * Skip a single protobuf field value by wire type.
 * @param {Buffer} buf
 * @param {number} offset
 * @param {number} end
 * @param {number} wireType
 * @returns {number}
 */
function skipProtoField(buf, offset, end, wireType) {
  if (wireType === 0) {
    let pos = offset;
    let count = 0;
    while (pos < end) {
      const byte = buf.readUInt8(pos);
      pos += 1;
      count += 1;
      if ((byte & 0x80) === 0) return pos;
      if (count >= 10) throw new Error('protobuf varint too long in AndroidManifest.xml');
    }
    throw new Error('truncated protobuf varint in AndroidManifest.xml');
  }
  if (wireType === 1) {
    if (offset + 8 > end) throw new Error('truncated protobuf fixed64 in AndroidManifest.xml');
    return offset + 8;
  }
  if (wireType === 2) {
    const len = readVarint32(buf, offset, end);
    if (len.next + len.value > end) throw new Error('truncated protobuf length-delimited field in AndroidManifest.xml');
    return len.next + len.value;
  }
  if (wireType === 5) {
    if (offset + 4 > end) throw new Error('truncated protobuf fixed32 in AndroidManifest.xml');
    return offset + 4;
  }
  throw new Error(`unsupported protobuf wire type ${wireType} in AndroidManifest.xml`);
}

/**
 * Read a length-delimited protobuf slice.
 * @param {Buffer} buf
 * @param {number} offset
 * @param {number} end
 * @returns {{ start: number; stop: number; next: number }}
 */
function readLenDelimited(buf, offset, end) {
  const len = readVarint32(buf, offset, end);
  const start = len.next;
  const stop = start + len.value;
  if (stop > end) {
    throw new Error('truncated protobuf submessage in AndroidManifest.xml');
  }
  return { start, stop, next: stop };
}

/**
 * Parse aapt2 XmlAttribute: field 1 = namespace_uri, field 2 = name, field 3 = value.
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} end
 * @returns {{ namespaceUri: string; name: string; value: string }}
 */
function parseXmlAttribute(buf, start, end) {
  let namespaceUri = '';
  let name = '';
  let value = '';
  let pos = start;
  while (pos < end) {
    const tag = readVarint32(buf, pos, end);
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x07;
    if (wireType === 2 && (fieldNumber === 1 || fieldNumber === 2 || fieldNumber === 3)) {
      const slice = readLenDelimited(buf, tag.next, end);
      const text = buf.subarray(slice.start, slice.stop).toString('utf8');
      if (fieldNumber === 1) namespaceUri = text;
      else if (fieldNumber === 2) name = text;
      else value = text;
      pos = slice.next;
    } else {
      pos = skipProtoField(buf, tag.next, end, wireType);
    }
  }
  return { namespaceUri, name, value };
}

/**
 * Extract the `package` attribute from a proto-encoded aapt2 `XmlNode` manifest.
 * Follows `aapt.pb.XmlNode` (field 1 = element) -> `XmlElement` (field 2 = namespace_uri,
 * field 3 = name, field 4 = attribute) -> `XmlAttribute` (field 1 = namespace_uri, field 2 = name, field 3 = value).
 * @param {Buffer} manifestBuf
 * @returns {string}
 */
export function parseAabManifestPackage(manifestBuf) {
  let pos = 0;
  let rootElement = null;
  while (pos < manifestBuf.length) {
    const tag = readVarint32(manifestBuf, pos, manifestBuf.length);
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x07;
    if (fieldNumber === 1 && wireType === 2) {
      if (rootElement !== null) {
        throw new Error('AndroidManifest.xml contains multiple root elements');
      }
      rootElement = readLenDelimited(manifestBuf, tag.next, manifestBuf.length);
      pos = rootElement.next;
    } else {
      pos = skipProtoField(manifestBuf, tag.next, manifestBuf.length, wireType);
    }
  }
  if (!rootElement) {
    throw new Error('AndroidManifest.xml is missing root XmlElement');
  }

  let elNamespace = '';
  let elName = '';
  /** @type {Array<{ namespaceUri: string; name: string; value: string }>} */
  const attrs = [];
  let epos = rootElement.start;
  while (epos < rootElement.stop) {
    const tag = readVarint32(manifestBuf, epos, rootElement.stop);
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x07;
    if (fieldNumber === 2 && wireType === 2) {
      const slice = readLenDelimited(manifestBuf, tag.next, rootElement.stop);
      elNamespace = manifestBuf.subarray(slice.start, slice.stop).toString('utf8');
      epos = slice.next;
    } else if (fieldNumber === 3 && wireType === 2) {
      const slice = readLenDelimited(manifestBuf, tag.next, rootElement.stop);
      elName = manifestBuf.subarray(slice.start, slice.stop).toString('utf8');
      epos = slice.next;
    } else if (fieldNumber === 4 && wireType === 2) {
      const slice = readLenDelimited(manifestBuf, tag.next, rootElement.stop);
      attrs.push(parseXmlAttribute(manifestBuf, slice.start, slice.stop));
      epos = slice.next;
    } else {
      epos = skipProtoField(manifestBuf, tag.next, rootElement.stop, wireType);
    }
  }

  if (elNamespace !== '' || elName !== 'manifest') {
    throw new Error(`AndroidManifest.xml root element must be <manifest> (got "${elName || 'empty'}")`);
  }
  const pkgAttrs = attrs.filter((a) => a.namespaceUri === '' && a.name === 'package');
  if (pkgAttrs.length !== 1 || !pkgAttrs[0]) {
    throw new Error(`AndroidManifest.xml must have exactly one package attribute (found ${pkgAttrs.length})`);
  }
  return pkgAttrs[0].value;
}

// --- Minimal ZIP central directory reader for `.aab` verification ---

/**
 * Find the End of Central Directory (EOCD) offset in a ZIP buffer.
 * @param {Buffer} buf
 * @returns {number}
 */
function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  throw new Error('AAB is not a valid ZIP archive (EOCD record not found)');
}

/**
 * Extract a single entry payload from a ZIP buffer with strict bounds and zip-bomb cap.
 * @param {Buffer} buf
 * @param {{ method: number; compressedSize: number; uncompressedSize: number; localHeaderOffset: number; name: string }} entry
 * @param {number} maxUncompressed
 * @returns {Buffer}
 */
function extractZipEntry(buf, entry, maxUncompressed) {
  const lfh = entry.localHeaderOffset;
  if (lfh < 0 || lfh + 30 > buf.length || buf.readUInt32LE(lfh) !== 0x04034b50) {
    throw new Error(`AAB local file header invalid for ${entry.name}`);
  }
  const localMethod = buf.readUInt16LE(lfh + 8);
  if (localMethod !== entry.method) {
    throw new Error(`AAB local file header compression method mismatch for ${entry.name}`);
  }
  const nameLen = buf.readUInt16LE(lfh + 26);
  const extraLen = buf.readUInt16LE(lfh + 28);
  const nameEnd = lfh + 30 + nameLen;
  if (nameEnd > buf.length) {
    throw new Error(`AAB local file header name truncated for ${entry.name}`);
  }
  const localName = buf.subarray(lfh + 30, nameEnd).toString('utf8');
  if (localName !== entry.name) {
    throw new Error(`AAB local file header name mismatch for ${entry.name}`);
  }
  const dataStart = nameEnd + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw new Error(`AAB entry payload truncated for ${entry.name}`);
  }
  if (entry.uncompressedSize > maxUncompressed) {
    throw new Error(`AAB entry ${entry.name} exceeds max allowed size (${maxUncompressed} bytes)`);
  }
  const raw = buf.subarray(dataStart, dataEnd);
  if (entry.method === 0) {
    if (raw.length > maxUncompressed || raw.length !== entry.uncompressedSize) {
      throw new Error(`AAB entry ${entry.name} size mismatch or exceeds max allowed size`);
    }
    return raw;
  }
  if (entry.method === 8) {
    const inflated = inflateRawSync(raw, { maxOutputLength: maxUncompressed });
    if (inflated.length !== entry.uncompressedSize) {
      throw new Error(`AAB entry ${entry.name} inflated size mismatch`);
    }
    return inflated;
  }
  throw new Error(`AAB entry ${entry.name} uses unsupported compression method ${entry.method}`);
}

/**
 * Verify an `.aab` buffer is a valid ZIP containing `BundleConfig.pb` and
 * `base/manifest/AndroidManifest.xml` matching `expectedPackage`.
 * @param {Buffer} buf
 * @param {{ expectedPackage?: string; minBytes?: number; maxBytes?: number }} [opts]
 * @returns {{ sizeBytes: number; packageName: string; hasBundleConfig: true }}
 */
export function verifyAabBuffer(buf, opts = {}) {
  const expectedPackage = opts.expectedPackage ?? EXPECTED_PACKAGE_NAME;
  const minBytes = opts.minBytes ?? MIN_AAB_BYTES;
  const maxBytes = opts.maxBytes ?? MAX_AAB_BYTES;

  if (!Buffer.isBuffer(buf) || buf.length < minBytes) {
    throw new Error(`AAB buffer is too small (expected at least ${minBytes} bytes)`);
  }
  if (buf.length > maxBytes) {
    throw new Error(`AAB buffer exceeds max allowed size (${maxBytes} bytes)`);
  }
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('AAB does not start with a valid ZIP local file header');
  }

  const eocdOffset = findEocdOffset(buf);
  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new Error('multi-disk ZIP archives are not supported');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported for AAB verification');
  }
  if (entriesOnDisk !== totalEntries || cdOffset + cdSize > eocdOffset) {
    throw new Error('AAB central directory bounds are invalid');
  }

  /** @type {{ method: number; compressedSize: number; uncompressedSize: number; localHeaderOffset: number; name: string } | null} */
  let bundleConfigEntry = null;
  /** @type {{ method: number; compressedSize: number; uncompressedSize: number; localHeaderOffset: number; name: string } | null} */
  let manifestEntry = null;
  let pos = cdOffset;
  let seen = 0;

  while (pos < cdOffset + cdSize) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('AAB central directory entry signature is invalid');
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const next = pos + 46 + nameLen + extraLen + commentLen;
    if (next > cdOffset + cdSize) {
      throw new Error('AAB central directory entry exceeds directory bounds');
    }
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (name === 'BundleConfig.pb') {
      if (bundleConfigEntry !== null) throw new Error('AAB contains duplicate BundleConfig.pb entries');
      bundleConfigEntry = { method, compressedSize, uncompressedSize, localHeaderOffset, name };
    } else if (name === 'base/manifest/AndroidManifest.xml') {
      if (manifestEntry !== null) {
        throw new Error('AAB contains duplicate base/manifest/AndroidManifest.xml entries');
      }
      manifestEntry = { method, compressedSize, uncompressedSize, localHeaderOffset, name };
    }
    pos = next;
    seen += 1;
  }

  if (seen !== totalEntries) {
    throw new Error('AAB central directory entry count mismatch');
  }
  if (!bundleConfigEntry) {
    throw new Error('AAB is missing BundleConfig.pb');
  }
  const bcLfh = bundleConfigEntry.localHeaderOffset;
  if (bcLfh < 0 || bcLfh + 30 > buf.length || buf.readUInt32LE(bcLfh) !== 0x04034b50) {
    throw new Error('AAB local file header invalid for BundleConfig.pb');
  }
  const bcNameLen = buf.readUInt16LE(bcLfh + 26);
  if (bcLfh + 30 + bcNameLen > buf.length || buf.subarray(bcLfh + 30, bcLfh + 30 + bcNameLen).toString('utf8') !== 'BundleConfig.pb') {
    throw new Error('AAB local file header name mismatch for BundleConfig.pb');
  }
  if (!manifestEntry) {
    throw new Error('AAB is missing base/manifest/AndroidManifest.xml');
  }

  const manifestBuf = extractZipEntry(buf, manifestEntry, MAX_MANIFEST_BYTES);
  const packageName = parseAabManifestPackage(manifestBuf);
  if (packageName !== expectedPackage) {
    throw new Error(`AAB package name mismatch: expected "${expectedPackage}", found "${packageName}"`);
  }

  return { sizeBytes: buf.length, packageName, hasBundleConfig: true };
}

/**
 * Download an EAS artifact via HTTPS with strict allowlist enforcement on every redirect hop.
 * @param {string | URL} initialUrl
 * @param {string} outPath
 * @param {{ fetchImpl?: typeof fetch; maxBytes?: number; expectedPackage?: string; minBytes?: number }} [opts]
 * @returns {Promise<{ sizeBytes: number; packageName: string; finalUrlRedacted: string }>}
 */
export async function downloadAndVerifyAab(initialUrl, outPath, opts = {}) {
  const fetchFn = opts.fetchImpl ?? fetch;
  const maxBytes = opts.maxBytes ?? MAX_AAB_BYTES;
  let currentUrl = validateArtifactUrl(typeof initialUrl === 'string' ? initialUrl : initialUrl.toString());

  const downloadSignal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  /** @type {Response | undefined} */
  let response;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    response = await fetchFn(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: downloadSignal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`artifact redirect (${response.status}) missing Location header`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`artifact download exceeded ${MAX_REDIRECTS} redirects`);
      }
      currentUrl = validateArtifactUrl(new URL(location, currentUrl).toString());
      continue;
    }
    break;
  }

  if (!response || !response.ok) {
    await response?.body?.cancel().catch(() => {});
    throw new Error(`artifact download failed with HTTP ${response?.status ?? 'unknown'}`);
  }
  const declaredLen = response.headers.get('content-length');
  if (declaredLen !== null && /^\d+$/.test(declaredLen) && Number(declaredLen) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`artifact content-length (${declaredLen}) exceeds max allowed size (${maxBytes})`);
  }

  const ws = createWriteStream(outPath, { flags: 'w', mode: 0o600 });
  let total = 0;
  try {
    if (!response.body) {
      throw new Error('artifact download returned an empty response body');
    }
    const reader = response.body.getReader();
    const sink = Writable.toWeb(ws);
    const writer = sink.getWriter();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel('artifact exceeds maximum size').catch(() => {});
          throw new Error(`artifact download exceeded max allowed size (${maxBytes} bytes)`);
        }
        await writer.write(value);
      }
      await writer.close();
    } catch (err) {
      await writer.abort(err).catch(() => {});
      throw err;
    }

    const buf = readFileSync(outPath);
    const verified = verifyAabBuffer(buf, {
      ...(opts.expectedPackage !== undefined ? { expectedPackage: opts.expectedPackage } : {}),
      ...(opts.minBytes !== undefined ? { minBytes: opts.minBytes } : {}),
      maxBytes,
    });
    return {
      sizeBytes: verified.sizeBytes,
      packageName: verified.packageName,
      finalUrlRedacted: redactUrl(currentUrl),
    };
  } catch (err) {
    ws.destroy();
    rmSync(outPath, { force: true });
    throw err;
  }
}

/**
 * Construct the exact Google Play Android Publisher v3 REST request plan.
 * Always enforces package `vn.ludy.app` and track `internal` only.
 * @param {{
 *   packageName?: string;
 *   track?: string;
 *   status: string;
 *   releaseName?: string | undefined;
 *   editId?: string;
 *   versionCode?: string | number;
 * }} opts
 */
export function buildPlayRequests(opts) {
  const packageName = opts.packageName ?? EXPECTED_PACKAGE_NAME;
  if (packageName !== EXPECTED_PACKAGE_NAME) {
    throw new Error(`packageName must be "${EXPECTED_PACKAGE_NAME}" (received "${packageName}")`);
  }
  const track = validateTrack(opts.track ?? ALLOWED_TRACK);
  const status = validateReleaseStatus(opts.status);
  const releaseName = validateReleaseName(opts.releaseName);
  const editId = opts.editId ?? '{editId}';
  const versionCode = opts.versionCode === undefined ? '{versionCode}' : String(opts.versionCode);

  if (editId !== '{editId}' && !EDIT_ID_RE.test(editId)) {
    throw new Error('Google Play editId contains invalid characters');
  }
  if (versionCode !== '{versionCode}' && !VERSION_CODE_RE.test(versionCode)) {
    throw new Error('Google Play versionCode must be a positive integer');
  }

  const encodedPkg = encodeURIComponent(packageName);
  const encodedEdit = editId === '{editId}' ? editId : encodeURIComponent(editId);

  /** @type {{ status: 'draft' | 'completed'; versionCodes: string[]; name?: string }} */
  const release = { status, versionCodes: [versionCode] };
  if (releaseName !== undefined) {
    release.name = releaseName;
  }

  return {
    packageName,
    track,
    status,
    insertEdit: {
      method: 'POST',
      url: `${PLAY_API_BASE}/applications/${encodedPkg}/edits`,
      body: {},
    },
    uploadBundle: {
      method: 'POST',
      url: `${PLAY_UPLOAD_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/bundles?uploadType=media`,
      contentType: 'application/octet-stream',
    },
    updateTrack: {
      method: 'PUT',
      url: `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}/tracks/${track}`,
      body: {
        track,
        releases: [release],
      },
    },
    commitEdit: {
      method: 'POST',
      url: `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}:commit`,
    },
    deleteEdit: {
      method: 'DELETE',
      url: `${PLAY_API_BASE}/applications/${encodedPkg}/edits/${encodedEdit}`,
    },
  };
}

/**
 * Replace ASCII control characters with spaces and scrub likely sensitive substrings
 * from a Google Play error message before surfacing it in logs or thrown errors.
 * @param {string} raw
 * @param {string} [secretToken]
 * @returns {string}
 */
function sanitizePlayErrorMessage(raw, secretToken = '') {
  let msg = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    msg += code < 0x20 || code === 0x7f ? ' ' : raw[i];
  }
  if (secretToken !== '') {
    msg = msg.replaceAll(secretToken, '[REDACTED]');
  }
  msg = msg
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?\b/g, '[REDACTED]')
    .replace(/https?:\/\/[^\s'"]+/gi, '[REDACTED_URL]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\bprojects\/[^\s'"]+/gi, 'projects/[REDACTED]')
    .replace(/\bproject\s+[^\s'"]*\d[^\s'"]*/gi, 'project [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (msg.length > MAX_ERROR_MESSAGE_CHARS) {
    return `${msg.slice(0, MAX_ERROR_MESSAGE_CHARS)}...`;
  }
  return msg;
}

/**
 * Read a bounded, redacted `error.status` / `error.message` suffix from a failed
 * Google Play v3 API response. Always cancels unconsumed or oversized bodies.
 * @param {Response} res
 * @param {string} [secretToken]
 * @returns {Promise<string>}
 */
export async function readRedactedPlayError(res, secretToken = '') {
  const contentType = (res.headers.get('content-type') ?? '').trim();
  if (contentType !== '' && !ALLOWED_ERROR_CONTENT_TYPE_RE.test(contentType)) {
    await res.body?.cancel().catch(() => {});
    return '';
  }
  const declaredLen = res.headers.get('content-length');
  if (declaredLen !== null && /^\d+$/.test(declaredLen) && Number(declaredLen) > MAX_ERROR_BYTES) {
    await res.body?.cancel().catch(() => {});
    return '';
  }
  if (!res.body) {
    return '';
  }

  const reader = res.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  let completed = false;
  let cancelled = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      total += value.byteLength;
      if (total > MAX_ERROR_BYTES) {
        cancelled = true;
        await reader.cancel('error body exceeds max size').catch(() => {});
        return '';
      }
      chunks.push(value);
    }
  } catch {
    return '';
  } finally {
    if (!completed && !cancelled) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } catch {
    return '';
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return '';
  }
  const errorObj = /** @type {Record<string, unknown>} */ (parsed)['error'];
  if (typeof errorObj !== 'object' || errorObj === null || Array.isArray(errorObj)) {
    return '';
  }
  const errorRec = /** @type {Record<string, unknown>} */ (errorObj);
  const rawStatus = typeof errorRec['status'] === 'string' ? errorRec['status'].trim() : '';
  const status = PLAY_ERROR_STATUS_RE.test(rawStatus) ? rawStatus : '';
  const rawMessage = typeof errorRec['message'] === 'string' ? errorRec['message'] : '';
  const message = sanitizePlayErrorMessage(rawMessage, secretToken);

  if (status !== '' && message !== '') return ` (${status}: ${message})`;
  if (status !== '') return ` (${status})`;
  if (message !== '') return ` (${message})`;
  return '';
}

/**
 * Execute the Google Play Android Publisher v3 upload sequence for the internal track.
 * Never logs or includes the access token in errors or return values.
 * @param {{
 *   aabBuffer: Buffer;
 *   accessToken: string;
 *   track?: string;
 *   status: string;
 *   releaseName?: string | undefined;
 *   fetchImpl?: typeof fetch;
 * }} opts
 * @returns {Promise<{ editId: string; versionCode: string; track: 'internal'; status: 'draft' | 'completed' }>}
 */
export async function submitAabToPlayInternal(opts) {
  const token = (opts.accessToken ?? '').trim();
  if (token === '') {
    throw new Error('Missing GOOGLE_OAUTH_ACCESS_TOKEN for Google Play submission');
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const basePlan = buildPlayRequests({
    track: opts.track ?? ALLOWED_TRACK,
    status: opts.status,
    releaseName: opts.releaseName,
  });

  const authHeader = { Authorization: `Bearer ${token}` };

  // 1. Create edit transaction.
  const editRes = await fetchFn(basePlan.insertEdit.url, {
    method: basePlan.insertEdit.method,
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify(basePlan.insertEdit.body),
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });
  if (!editRes.ok) {
    const detail = await readRedactedPlayError(editRes, token);
    throw new Error(`Google Play edits.insert failed with HTTP ${editRes.status}${detail}`);
  }
  const editBody = await editRes.json();
  const editJson = typeof editBody === 'object' && editBody !== null && !Array.isArray(editBody)
    ? /** @type {Record<string, unknown>} */ (editBody)
    : undefined;
  const editId = typeof editJson?.['id'] === 'string' ? editJson['id'].trim() : '';
  if (!EDIT_ID_RE.test(editId)) {
    throw new Error('Google Play edits.insert returned an invalid edit id');
  }

  let committed = false;
  try {
    // 2. Upload AAB binary.
    const uploadPlan = buildPlayRequests({
      track: basePlan.track,
      status: basePlan.status,
      releaseName: opts.releaseName,
      editId,
    });
    const uploadRes = await fetchFn(uploadPlan.uploadBundle.url, {
      method: uploadPlan.uploadBundle.method,
      headers: {
        ...authHeader,
        'Content-Type': uploadPlan.uploadBundle.contentType,
        'Content-Length': String(opts.aabBuffer.byteLength),
      },
      body: new Uint8Array(opts.aabBuffer.buffer, opts.aabBuffer.byteOffset, opts.aabBuffer.byteLength),
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (!uploadRes.ok) {
      const detail = await readRedactedPlayError(uploadRes, token);
      throw new Error(`Google Play edits.bundles.upload failed with HTTP ${uploadRes.status}${detail}`);
    }
    const bundleBody = await uploadRes.json();
    const bundleJson = typeof bundleBody === 'object' && bundleBody !== null && !Array.isArray(bundleBody)
      ? /** @type {Record<string, unknown>} */ (bundleBody)
      : undefined;
    const versionCode =
      typeof bundleJson?.['versionCode'] === 'number' || typeof bundleJson?.['versionCode'] === 'string'
        ? String(bundleJson['versionCode']).trim()
        : '';
    if (!VERSION_CODE_RE.test(versionCode)) {
      throw new Error('Google Play edits.bundles.upload returned an invalid versionCode');
    }

    // 3. Assign bundle to internal track only.
    const trackPlan = buildPlayRequests({
      track: basePlan.track,
      status: basePlan.status,
      releaseName: opts.releaseName,
      editId,
      versionCode,
    });
    const trackRes = await fetchFn(trackPlan.updateTrack.url, {
      method: trackPlan.updateTrack.method,
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify(trackPlan.updateTrack.body),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    if (!trackRes.ok) {
      const detail = await readRedactedPlayError(trackRes, token);
      throw new Error(`Google Play edits.tracks.update failed with HTTP ${trackRes.status}${detail}`);
    }
    await trackRes.body?.cancel().catch(() => {});

    // 4. Commit edit transaction.
    const commitRes = await fetchFn(trackPlan.commitEdit.url, {
      method: trackPlan.commitEdit.method,
      headers: authHeader,
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    if (!commitRes.ok) {
      const detail = await readRedactedPlayError(commitRes, token);
      throw new Error(`Google Play edits.commit failed with HTTP ${commitRes.status}${detail}`);
    }
    await commitRes.body?.cancel().catch(() => {});
    committed = true;

    return {
      editId,
      versionCode,
      track: basePlan.track,
      status: basePlan.status,
    };
  } finally {
    if (!committed) {
      const cleanupPlan = buildPlayRequests({
        track: basePlan.track,
        status: basePlan.status,
        editId,
      });
      await fetchFn(cleanupPlan.deleteEdit.url, {
        method: cleanupPlan.deleteEdit.method,
        headers: authHeader,
        signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
      })
        .then((res) => res.body?.cancel().catch(() => {}))
        .catch(() => {});
    }
  }
}

/**
 * Parse CLI arguments strictly (rejects unknown flags or missing values).
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const out = {
    dryRun: false,
    downloadOnly: false,
    track: ALLOWED_TRACK,
    status: 'draft',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      out['dryRun'] = true;
    } else if (arg === '--download-only') {
      out['downloadOnly'] = true;
    } else if (
      arg === '--eas-build-id' ||
      arg === '--project-id' ||
      arg === '--track' ||
      arg === '--status' ||
      arg === '--release-name' ||
      arg === '--build-metadata' ||
      arg === '--aab' ||
      arg === '--out'
    ) {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) {
        throw new Error(`missing value for ${arg}`);
      }
      out[arg.slice(2)] = val;
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return {
    dryRun: Boolean(out['dryRun']),
    downloadOnly: Boolean(out['downloadOnly']),
    easBuildId: typeof out['eas-build-id'] === 'string' ? out['eas-build-id'] : undefined,
    projectId: typeof out['project-id'] === 'string' ? out['project-id'] : undefined,
    track: typeof out['track'] === 'string' ? out['track'] : ALLOWED_TRACK,
    status: typeof out['status'] === 'string' ? out['status'] : 'draft',
    releaseName: typeof out['release-name'] === 'string' ? out['release-name'] : undefined,
    buildMetadataPath: typeof out['build-metadata'] === 'string' ? out['build-metadata'] : undefined,
    aabPath: typeof out['aab'] === 'string' ? out['aab'] : undefined,
    outPath: typeof out['out'] === 'string' ? out['out'] : undefined,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const easBuildId = validateUuid(args.easBuildId, 'eas_build_id');
  const track = validateTrack(args.track);
  const status = validateReleaseStatus(args.status);
  const releaseName = validateReleaseName(args.releaseName);

  if (args.downloadOnly && args.dryRun) {
    throw new Error('--download-only and --dry-run cannot be used together');
  }

  if (args.downloadOnly) {
    if (!args.buildMetadataPath || !args.outPath) {
      throw new Error('--download-only requires --build-metadata and --out');
    }
    const rawMeta = JSON.parse(readFileSync(args.buildMetadataPath, 'utf8'));
    const meta = validateEasBuildMetadata(rawMeta, {
      expectedBuildId: easBuildId,
      expectedProjectId: args.projectId,
    });
    const downloaded = await downloadAndVerifyAab(meta.artifactUrl, args.outPath, {
      expectedPackage: EXPECTED_PACKAGE_NAME,
    });
    console.log(
      JSON.stringify({
        mode: 'download-only',
        easBuildId: meta.buildId,
        packageName: downloaded.packageName,
        sizeBytes: downloaded.sizeBytes,
        source: downloaded.finalUrlRedacted,
      }),
    );
    return;
  }

  const plan = buildPlayRequests({
    track,
    status,
    releaseName,
  });

  /** @type {{ sizeBytes: number; packageName: string; hasBundleConfig: true } | undefined} */
  let aabInfo;
  /** @type {Buffer | undefined} */
  let aabBuffer;
  if (args.aabPath) {
    const stats = statSync(args.aabPath);
    if (!stats.isFile()) {
      throw new Error('--aab path must be a regular file');
    }
    if (stats.size < MIN_AAB_BYTES || stats.size > MAX_AAB_BYTES) {
      throw new Error(`--aab file size must be between ${MIN_AAB_BYTES} and ${MAX_AAB_BYTES} bytes`);
    }
    aabBuffer = readFileSync(args.aabPath);
    aabInfo = verifyAabBuffer(aabBuffer, { expectedPackage: EXPECTED_PACKAGE_NAME });
  }

  if (args.dryRun) {
    console.log(
      JSON.stringify(
        {
          mode: 'dry-run',
          easBuildId,
          ...(aabInfo ? { aab: aabInfo } : {}),
          plan,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!aabBuffer) {
    throw new Error('--aab is required when not running with --dry-run');
  }
  const accessToken = process.env['GOOGLE_OAUTH_ACCESS_TOKEN'] ?? '';
  const result = await submitAabToPlayInternal({
    aabBuffer,
    accessToken,
    track,
    status,
    releaseName,
  });
  console.log(
    JSON.stringify({
      mode: 'submitted',
      easBuildId,
      packageName: EXPECTED_PACKAGE_NAME,
      ...result,
    }),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`::error::${message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
    process.exitCode = 1;
  });
}
