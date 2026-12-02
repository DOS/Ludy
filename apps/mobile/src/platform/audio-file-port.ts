// SPDX-License-Identifier: AGPL-3.0-only
// Platform port for local recorded audio file metadata, listing, and cleanup backed by Expo SDK 58 expo-file-system (issues #5869, #5988).
// `deleteFile` is strictly confined to recorder audio files inside `ExpoAudio` or `Audio` under `Paths.cache` and treats all other URIs as a no-op.

import type { LocalAudioFileEntry, LocalAudioFilePort } from './audio-recorder.ts';
import { isSafeLocalReceiptUri } from './media.ts';

export interface ExpoFileInfoLike {
  exists?: boolean;
  size?: number | null;
  modificationTime?: number | null;
}

export interface ExpoFileLike {
  readonly uri: string;
  readonly exists: boolean;
  readonly size: number;
  readonly lastModified?: number | null;
  readonly modificationTime?: number | null;
  info?(): ExpoFileInfoLike;
  delete(): void;
}

export interface ExpoDirectoryLike {
  readonly uri: string;
  readonly exists: boolean;
  list(): (ExpoDirectoryLike | ExpoFileLike)[];
}

export interface ExpoFileSystemModuleLike {
  File?: new (...uris: unknown[]) => ExpoFileLike;
  Directory?: new (...uris: unknown[]) => ExpoDirectoryLike;
  Paths?: {
    cache?: ExpoDirectoryLike | string | null;
  };
  getInfoAsync?(uri: string): Promise<{ exists: boolean; size?: number; modificationTime?: number; isDirectory?: boolean }>;
  deleteAsync?(uri: string, options?: { idempotent?: boolean }): Promise<void>;
}

export type ExpoFileSystemLoader = () => Promise<ExpoFileSystemModuleLike | null>;

/**
 * Native expo-audio v58 writes recordings under `<cache>/ExpoAudio` on iOS and `<cache>/Audio` on Android.
 */
const DEFAULT_RECORDING_SUBDIRS = ['ExpoAudio', 'Audio'] as const;
const SAFE_FILE_URI_RE = /^file:\/\/(?:localhost)?\//i;
// Keep listFiles strictly on native expo-audio recorder extensions (do not auto-sweep .mp3).
const LISTABLE_AUDIO_FILE_EXT_RE = /^[^/\\]+\.(?:m4a|mp4|caf|aac|3gp|wav|ogg|webm)$/i;
const DELETABLE_AUDIO_FILE_EXT_RE = /^[^/\\]+\.(?:m4a|mp4|caf|aac|3gp|wav|ogg|webm|mp3)$/i;
// oxlint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function defaultExpoFileSystemLoader(): Promise<ExpoFileSystemModuleLike | null> {
  return import('expo-file-system')
    .then((mod) => {
      if (!mod || typeof mod !== 'object') return null;
      const candidate = mod as unknown as Partial<ExpoFileSystemModuleLike>;
      if (
        typeof candidate.File !== 'function' &&
        typeof candidate.getInfoAsync !== 'function' &&
        typeof candidate.deleteAsync !== 'function'
      ) {
        return null;
      }
      return candidate as ExpoFileSystemModuleLike;
    })
    .catch(() => null);
}

function isAudioRecordingUri(uri: string): boolean {
  const trimmed = uri.trim();
  if (!SAFE_FILE_URI_RE.test(trimmed) || !isSafeLocalReceiptUri(trimmed)) return false;
  const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? '';
  const lastSlash = pathOnly.lastIndexOf('/');
  const filename = lastSlash >= 0 ? pathOnly.slice(lastSlash + 1) : pathOnly;
  return LISTABLE_AUDIO_FILE_EXT_RE.test(filename);
}

function sanitizeRecordingSubdirs(recordingSubdirs: readonly string[]): string[] {
  const result: string[] = [];
  for (const subdir of recordingSubdirs) {
    const clean = subdir.trim();
    if (!clean || clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\')) {
      continue;
    }
    result.push(clean);
  }
  return result;
}

function readCacheBaseUri(mod: ExpoFileSystemModuleLike): string | null {
  try {
    const cache = mod.Paths?.cache;
    if (typeof cache === 'string') return cache.trim() || null;
    if (cache && typeof cache === 'object' && typeof cache.uri === 'string') {
      return cache.uri.trim() || null;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeIosPrivatePrefix(segments: readonly string[]): readonly string[] {
  // On iOS, `/var` and `/tmp` are symlinks to `/private/var` and `/private/tmp`.
  if (segments[0] === 'private' && (segments[1] === 'var' || segments[1] === 'tmp')) {
    return segments.slice(1);
  }
  return segments;
}

function parseSafeFileSegments(uri: string, options: { allowTrailingSlash: boolean }): string[] | null {
  if (typeof uri !== 'string') return null;
  const trimmed = uri.trim();
  if (!SAFE_FILE_URI_RE.test(trimmed) || !isSafeLocalReceiptUri(trimmed)) return null;
  if (/[?#\\]/.test(trimmed)) return null;

  const pathPart = trimmed.replace(/^file:\/\/(?:localhost)?/i, '');
  if (!options.allowTrailingSlash && pathPart.endsWith('/')) return null;

  const rawSegments = pathPart.split('/').filter((segment) => segment.length > 0);
  if (rawSegments.length === 0) return null;

  const decodedSegments: string[] = [];
  for (const rawSegment of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      CONTROL_CHAR_RE.test(decoded)
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }
  return decodedSegments;
}

function isDeletableRecorderUri(
  uri: string,
  cacheUri: string,
  allowedSubdirs: ReadonlySet<string>,
): boolean {
  if (allowedSubdirs.size === 0) return false;
  const rawCacheSegments = parseSafeFileSegments(cacheUri, { allowTrailingSlash: true });
  const rawFileSegments = parseSafeFileSegments(uri, { allowTrailingSlash: false });
  if (!rawCacheSegments || !rawFileSegments) return false;

  const cacheSegments = normalizeIosPrivatePrefix(rawCacheSegments);
  const fileSegments = normalizeIosPrivatePrefix(rawFileSegments);

  // Require `<cacheRoot>/<allowedSubdir>/<audioFilename>` directly (never cache root or nested subdirectories).
  if (fileSegments.length !== cacheSegments.length + 2) return false;
  for (let i = 0; i < cacheSegments.length; i += 1) {
    if (fileSegments[i] !== cacheSegments[i]) return false;
  }

  const parentDir = fileSegments[cacheSegments.length] ?? '';
  const filename = fileSegments[cacheSegments.length + 1] ?? '';
  return allowedSubdirs.has(parentDir) && DELETABLE_AUDIO_FILE_EXT_RE.test(filename);
}

function normalizePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.trunc(value);
}

/**
 * Minimum plausible Unix millisecond timestamp (~1973-03-03T09:46:40Z).
 * Unix seconds from 1970 through year 5138 are below 1e11, whereas modern millisecond
 * timestamps since 2001 are >= 1e12. Rejecting values below 1e11 prevents seconds-valued
 * platform timestamps from being read as 1970 and losing the 7-day orphan grace window.
 */
const MIN_PLAUSIBLE_MODIFIED_MS = 1e11;

function normalizeModifiedMs(value: unknown): number | null {
  const ms = normalizePositiveInt(value);
  if (ms === null || ms < MIN_PLAUSIBLE_MODIFIED_MS) return null;
  return ms;
}

/**
 * Reads a file's last modified time in milliseconds since epoch, returning `null` when
 * missing, non-finite, non-positive, or below {@link MIN_PLAUSIBLE_MODIFIED_MS} (seconds or garbage).
 */
function readModifiedMs(file: ExpoFileLike): number | null {
  // SDK 58 File.lastModified, File.modificationTime, and File.info().modificationTime are documented as milliseconds since epoch.
  const direct = normalizeModifiedMs(file.lastModified) ?? normalizeModifiedMs(file.modificationTime);
  if (direct !== null) return direct;
  if (typeof file.info === 'function') {
    try {
      const info = file.info();
      return normalizeModifiedMs(info?.modificationTime);
    } catch {
      return null;
    }
  }
  return null;
}

function isDirectoryEntry(entry: unknown, mod: ExpoFileSystemModuleLike): boolean {
  if (!entry || typeof entry !== 'object') return true;
  if (typeof mod.Directory === 'function' && entry instanceof mod.Directory) return true;
  if (typeof (entry as { list?: unknown }).list === 'function') return true;
  if ((entry as { isDirectory?: unknown }).isDirectory === true) return true;
  return false;
}

/**
 * Creates a {@link LocalAudioFilePort} backed by `expo-file-system`.
 *
 * `deleteFile` is strictly confined to `file://` audio files located directly inside the configured
 * recorder subfolders (`ExpoAudio` or `Audio` by default) under `Paths.cache`, and treats everything else
 * (other folders such as Documents, cache root files, nested subdirectories, non-audio extensions,
 * traversal paths, and non-`file://` schemes such as `content://`, `ph://`, or `assets-library://`) as a no-op.
 */
export function createExpoAudioFilePort(options?: {
  loadModule?: ExpoFileSystemLoader;
  recordingSubdirs?: readonly string[];
}): LocalAudioFilePort {
  const loadModule = options?.loadModule ?? defaultExpoFileSystemLoader;
  const allowedSubdirSet = new Set(sanitizeRecordingSubdirs(options?.recordingSubdirs ?? DEFAULT_RECORDING_SUBDIRS));
  let cachedModule: ExpoFileSystemModuleLike | null | undefined;

  async function resolveModule(): Promise<ExpoFileSystemModuleLike | null> {
    if (cachedModule !== undefined) return cachedModule;
    cachedModule = await loadModule().catch(() => null);
    return cachedModule;
  }

  return {
    async getSizeBytes(uri: string): Promise<number | null> {
      if (!isSafeLocalReceiptUri(uri)) return null;
      const mod = await resolveModule();
      if (!mod) return null;

      if (typeof mod.File === 'function') {
        try {
          const file = new mod.File(uri);
          if (!file.exists) return null;
          const direct = normalizePositiveInt(file.size);
          if (direct !== null) return direct;
          if (typeof file.info === 'function') {
            const info = file.info();
            if (info?.exists) return normalizePositiveInt(info.size);
          }
          return null;
        } catch {
          return null;
        }
      }

      if (typeof mod.getInfoAsync === 'function') {
        try {
          const info = await mod.getInfoAsync(uri);
          if (!info?.exists) return null;
          return normalizePositiveInt(info.size);
        } catch {
          return null;
        }
      }

      return null;
    },

    /**
     * Deletes a recorder audio file directly inside `ExpoAudio` or `Audio` (or configured `recordingSubdirs`)
     * under `Paths.cache`. Any other URI (other folders, cache root, nested subdirectories, non-audio files,
     * traversal paths, or non-`file://` schemes) is ignored as a no-op.
     */
    async deleteFile(uri: string): Promise<void> {
      if (typeof uri !== 'string') return;
      const trimmedUri = uri.trim();
      if (!SAFE_FILE_URI_RE.test(trimmedUri) || !isSafeLocalReceiptUri(trimmedUri)) return;
      const mod = await resolveModule();
      if (!mod) return;

      const cacheUri = readCacheBaseUri(mod);
      if (!cacheUri || !isDeletableRecorderUri(trimmedUri, cacheUri, allowedSubdirSet)) return;

      if (typeof mod.File === 'function') {
        try {
          const file = new mod.File(trimmedUri);
          if (file.exists) {
            file.delete();
          }
        } catch {
          // Idempotent cleanup: ignore missing or already-removed files.
        }
        return;
      }

      if (typeof mod.deleteAsync === 'function' && typeof mod.getInfoAsync === 'function') {
        try {
          const info = await mod.getInfoAsync(trimmedUri);
          // Fail closed unless getInfoAsync confirms the target exists and is not a directory (legacy deleteAsync is recursive).
          if (info?.exists !== true || info.isDirectory !== false) return;
          await mod.deleteAsync(trimmedUri, { idempotent: true });
        } catch {
          // Idempotent cleanup: ignore missing, unreadable, or already-removed files.
        }
      }
    },

    /**
     * Lists audio recording files inside the configured recorder subfolders only (never the cache root itself).
     */
    async listFiles(): Promise<LocalAudioFileEntry[]> {
      const mod = await resolveModule();
      if (!mod || typeof mod.Directory !== 'function') return [];

      let cacheBase: ExpoDirectoryLike | string | null | undefined;
      try {
        cacheBase = mod.Paths?.cache;
      } catch {
        return [];
      }
      if (!cacheBase) return [];

      const dirsToScan: ExpoDirectoryLike[] = [];
      try {
        for (const subdir of allowedSubdirSet) {
          dirsToScan.push(new mod.Directory(cacheBase, subdir));
        }
      } catch {
        return [];
      }

      const seenUris = new Set<string>();
      const results: LocalAudioFileEntry[] = [];

      for (const dir of dirsToScan) {
        try {
          if (!dir.exists) continue;
          const entries = dir.list();
          if (!Array.isArray(entries)) continue;
          for (const entry of entries) {
            if (isDirectoryEntry(entry, mod)) continue;
            const rawUri =
              typeof (entry as { uri?: unknown }).uri === 'string' ? (entry as { uri: string }).uri.trim() : '';
            if (!rawUri || !isAudioRecordingUri(rawUri) || seenUris.has(rawUri)) continue;
            seenUris.add(rawUri);
            const fileEntry = entry as ExpoFileLike;
            let modifiedMs = readModifiedMs(fileEntry);
            if (
              modifiedMs === null &&
              typeof mod.File === 'function' &&
              typeof fileEntry.lastModified === 'undefined' &&
              typeof fileEntry.modificationTime === 'undefined'
            ) {
              try {
                modifiedMs = readModifiedMs(new mod.File(rawUri));
              } catch {
                modifiedMs = null;
              }
            }
            results.push({ uri: rawUri, modifiedMs });
          }
        } catch {
          // Skip unreadable or missing directories without failing the scan.
        }
      }

      return results;
    },
  };
}
