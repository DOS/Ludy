// SPDX-License-Identifier: AGPL-3.0-only
// Platform port for local recorded audio file metadata, listing, and cleanup backed by Expo SDK 58 expo-file-system (issue #5869).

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
  getInfoAsync?(uri: string): Promise<{ exists: boolean; size?: number; modificationTime?: number }>;
  deleteAsync?(uri: string, options?: { idempotent?: boolean }): Promise<void>;
}

export type ExpoFileSystemLoader = () => Promise<ExpoFileSystemModuleLike | null>;

/**
 * Native expo-audio v58 writes recordings under `<cache>/ExpoAudio` on iOS and `<cache>/Audio` on Android.
 */
const DEFAULT_RECORDING_SUBDIRS = ['ExpoAudio', 'Audio'] as const;
const AUDIO_FILE_EXT_RE = /\.(?:m4a|mp4|caf|aac|3gp|wav|ogg|webm)$/i;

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
  if (!/^file:\/\//i.test(trimmed) || !isSafeLocalReceiptUri(trimmed)) return false;
  const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? '';
  return AUDIO_FILE_EXT_RE.test(pathOnly);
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

export function createExpoAudioFilePort(options?: {
  loadModule?: ExpoFileSystemLoader;
  recordingSubdirs?: readonly string[];
}): LocalAudioFilePort {
  const loadModule = options?.loadModule ?? defaultExpoFileSystemLoader;
  const recordingSubdirs = options?.recordingSubdirs ?? DEFAULT_RECORDING_SUBDIRS;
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

    async deleteFile(uri: string): Promise<void> {
      if (!isSafeLocalReceiptUri(uri)) return;
      const mod = await resolveModule();
      if (!mod) return;

      if (typeof mod.File === 'function') {
        try {
          const file = new mod.File(uri);
          if (file.exists) {
            file.delete();
          }
        } catch {
          // Idempotent cleanup: ignore missing or already-removed files.
        }
        return;
      }

      if (typeof mod.deleteAsync === 'function') {
        await mod.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
      }
    },

    /**
     * Lists audio recording files inside the configured recorder subfolders only (never the cache root itself).
     */
    async listFiles(): Promise<LocalAudioFileEntry[]> {
      const mod = await resolveModule();
      if (!mod || !mod.Paths?.cache || typeof mod.Directory !== 'function') return [];

      const cacheBase = mod.Paths.cache;
      const dirsToScan: ExpoDirectoryLike[] = [];
      try {
        for (const subdir of recordingSubdirs) {
          const clean = subdir.trim();
          if (!clean || clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\')) {
            continue;
          }
          dirsToScan.push(new mod.Directory(cacheBase, clean));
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
