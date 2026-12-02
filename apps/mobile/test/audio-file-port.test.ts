// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createExpoAudioFilePort,
  type ExpoDirectoryLike,
  type ExpoFileInfoLike,
  type ExpoFileLike,
  type ExpoFileSystemModuleLike,
} from '../src/platform/audio-file-port.ts';
import {
  createAudioRecorderPort,
  deviceAudioFilePort,
  deviceAudioRecorder,
  type ExpoAudioModuleLike,
  type LocalAudioFileEntry,
  type LocalAudioFilePort,
} from '../src/platform/audio-recorder.ts';

interface MockStoredFile {
  size: number;
  lastModified?: number | null;
  modificationTime?: number | null;
  infoModificationTime?: number | null;
}

function createFakeExpoFileSystem(initial: {
  cacheRoot?: string;
  existingDirs?: readonly string[];
  files?: Record<string, MockStoredFile>;
  extraEntriesByDir?: Record<string, Array<{ uri: string; isDir?: boolean }>>;
  throwOnDelete?: boolean;
}) {
  const cacheRoot = initial.cacheRoot ?? 'file:///var/mobile/Library/Caches';
  const existingDirs = new Set(
    (initial.existingDirs ?? [cacheRoot, `${cacheRoot}/ExpoAudio`, `${cacheRoot}/Audio`]).map((d) =>
      d.replace(/\/+$/, ''),
    ),
  );
  const files = new Map<string, MockStoredFile>(Object.entries(initial.files ?? {}));
  const constructedFileUris: string[] = [];
  const constructedDirUris: string[] = [];
  const listedDirUris: string[] = [];
  const deletedUris: string[] = [];

  function joinUri(parts: unknown[]): string {
    const raw = parts
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'uri' in part && typeof (part as { uri: unknown }).uri === 'string') {
          return (part as { uri: string }).uri;
        }
        return '';
      })
      .filter(Boolean);
    if (raw.length === 0) return '';
    return raw.reduce<string>((acc, seg) => {
      if (!acc) return seg.replace(/\/+$/, '');
      return `${acc.replace(/\/+$/, '')}/${seg.replace(/^\/+/, '')}`;
    }, '');
  }

  class MockFile implements ExpoFileLike {
    readonly uri: string;
    constructor(...uris: unknown[]) {
      this.uri = joinUri(uris);
      constructedFileUris.push(this.uri);
    }
    get exists(): boolean {
      return files.has(this.uri);
    }
    get size(): number {
      return files.get(this.uri)?.size ?? 0;
    }
    get lastModified(): number | null {
      const entry = files.get(this.uri);
      return entry && 'lastModified' in entry ? (entry.lastModified ?? null) : null;
    }
    get modificationTime(): number | null {
      const entry = files.get(this.uri);
      return entry && 'modificationTime' in entry ? (entry.modificationTime ?? null) : null;
    }
    info(): ExpoFileInfoLike {
      const entry = files.get(this.uri);
      if (!entry) return { exists: false };
      return {
        exists: true,
        size: entry.size,
        modificationTime: entry.infoModificationTime ?? entry.lastModified ?? entry.modificationTime ?? null,
      };
    }
    delete(): void {
      if (initial.throwOnDelete || !files.has(this.uri)) {
        throw new Error('File does not exist');
      }
      files.delete(this.uri);
      deletedUris.push(this.uri);
    }
  }

  class MockDirectory implements ExpoDirectoryLike {
    readonly uri: string;
    constructor(...uris: unknown[]) {
      this.uri = joinUri(uris);
      constructedDirUris.push(this.uri);
    }
    get exists(): boolean {
      return existingDirs.has(this.uri.replace(/\/+$/, ''));
    }
    list(): (ExpoDirectoryLike | ExpoFileLike)[] {
      const dirKey = this.uri.replace(/\/+$/, '');
      listedDirUris.push(dirKey);
      if (!existingDirs.has(dirKey)) {
        throw new Error('Directory does not exist');
      }
      const prefix = `${dirKey}/`;
      const results: (ExpoDirectoryLike | ExpoFileLike)[] = [];
      for (const fileUri of files.keys()) {
        if (!fileUri.startsWith(prefix)) continue;
        const rest = fileUri.slice(prefix.length);
        if (!rest || rest.includes('/')) continue;
        results.push(new MockFile(fileUri));
      }
      for (const subDir of existingDirs) {
        if (!subDir.startsWith(prefix)) continue;
        const rest = subDir.slice(prefix.length);
        if (!rest || rest.includes('/')) continue;
        results.push(new MockDirectory(subDir));
      }
      for (const extra of initial.extraEntriesByDir?.[dirKey] ?? []) {
        if (extra.isDir) {
          results.push(new MockDirectory(extra.uri));
        } else {
          results.push(new MockFile(extra.uri));
        }
      }
      return results;
    }
  }

  const mod: ExpoFileSystemModuleLike = {
    File: MockFile,
    Directory: MockDirectory,
    Paths: {
      cache: new MockDirectory(cacheRoot),
    },
  };

  return { mod, files, constructedFileUris, constructedDirUris, listedDirUris, deletedUris, cacheRoot };
}

describe('production audio file port wiring', () => {
  it('wires deviceAudioFilePort into deviceAudioRecorder and safely guards unsafe URIs in Node', async () => {
    const portRef: LocalAudioFilePort = deviceAudioFilePort;
    expect(typeof portRef.getSizeBytes).toBe('function');
    expect(typeof portRef.deleteFile).toBe('function');
    expect(typeof portRef.listFiles).toBe('function');

    expect(await portRef.getSizeBytes?.('https://evil.example/a.m4a')).toBeNull();
    expect(await portRef.getSizeBytes?.('file:///var/mobile/../escape.m4a')).toBeNull();
    await expect(portRef.deleteFile?.('https://evil.example/a.m4a')).resolves.toBeUndefined();
    await expect(portRef.deleteFile?.('file:///var/mobile/../escape.m4a')).resolves.toBeUndefined();
    await expect(deviceAudioRecorder.deleteLocalFile('https://evil.example/a.m4a')).resolves.toBeUndefined();
    await expect(deviceAudioRecorder.deleteLocalFile('file:///var/mobile/nonexistent.m4a')).resolves.toBeUndefined();

    const mobileRoot = join(import.meta.dirname, '..');
    const audioRecorderSrc = readFileSync(join(mobileRoot, 'src', 'platform', 'audio-recorder.ts'), 'utf8');
    const runtimeSrc = readFileSync(join(mobileRoot, 'src', 'runtime.ts'), 'utf8');
    expect(audioRecorderSrc).toContain('createAudioRecorderPort({ filePort: deviceAudioFilePort })');
    expect(runtimeSrc).toContain('deleteLocalFile: (uri) => deviceAudioRecorder.deleteLocalFile(uri)');
  });

  it('calls filePort.getSizeBytes and filePort.deleteFile from createAudioRecorderPort', async () => {
    const sizedUris: string[] = [];
    const deletedUris: string[] = [];

    const emptyPort = createAudioRecorderPort({
      loadModule: async () => ({
        async requestRecordingPermissionsAsync() {
          return { granted: true };
        },
        createAudioRecorder() {
          return {
            uri: 'file:///var/mobile/empty.m4a',
            async prepareToRecordAsync() {},
            record() {},
            pause() {},
            async stop() {},
          };
        },
      }),
      filePort: {
        async getSizeBytes(uri) {
          sizedUris.push(uri);
          return null;
        },
        async deleteFile(uri) {
          deletedUris.push(uri);
        },
      },
      fetchFn: async () => new Response(null, { status: 404 }),
    });

    expect(await emptyPort.start({ enableBackgroundRecording: false })).toEqual({ ok: true });
    expect(await emptyPort.stop()).toEqual({ ok: false, reason: 'empty' });
    expect(sizedUris).toEqual(['file:///var/mobile/empty.m4a']);
    expect(deletedUris).toEqual(['file:///var/mobile/empty.m4a']);
  });
});

describe('createExpoAudioFilePort', () => {
  it('reads byte sizes for valid file URIs, returns null for missing or unsafe URIs, and falls back to getInfoAsync', async () => {
    const fake = createFakeExpoFileSystem({
      files: {
        'file:///var/mobile/Library/Caches/ExpoAudio/rec-1.m4a': { size: 42_000, lastModified: 1_764_700_000_000 },
        'file:///var/mobile/Library/Caches/ExpoAudio/zero.m4a': { size: 0, lastModified: 1_764_700_000_000 },
      },
    });
    const port = createExpoAudioFilePort({ loadModule: async () => fake.mod });

    expect(await port.getSizeBytes?.('file:///var/mobile/Library/Caches/ExpoAudio/rec-1.m4a')).toBe(42_000);
    expect(await port.getSizeBytes?.('file:///var/mobile/Library/Caches/ExpoAudio/zero.m4a')).toBeNull();
    expect(await port.getSizeBytes?.('file:///var/mobile/Library/Caches/ExpoAudio/missing.m4a')).toBeNull();

    const beforeUnsafe = fake.constructedFileUris.length;
    expect(await port.getSizeBytes?.('https://evil.example/rec.m4a')).toBeNull();
    expect(await port.getSizeBytes?.('file:///var/mobile/../escape.m4a')).toBeNull();
    expect(await port.getSizeBytes?.('')).toBeNull();
    expect(fake.constructedFileUris.length).toBe(beforeUnsafe);

    const legacyCalls: string[] = [];
    const legacyPort = createExpoAudioFilePort({
      loadModule: async () => ({
        async getInfoAsync(uri) {
          legacyCalls.push(uri);
          return { exists: true, size: 8192 };
        },
      }),
    });
    expect(await legacyPort.getSizeBytes?.('file:///var/mobile/legacy.m4a')).toBe(8192);
    expect(legacyCalls).toEqual(['file:///var/mobile/legacy.m4a']);
  });

  it('deletes local files idempotently, ignores missing files, and never deletes unsafe URIs', async () => {
    const fake = createFakeExpoFileSystem({
      files: {
        'file:///var/mobile/Library/Caches/Audio/rec-2.m4a': { size: 1024 },
      },
    });
    const port = createExpoAudioFilePort({ loadModule: async () => fake.mod });

    await port.deleteFile?.('file:///var/mobile/Library/Caches/Audio/rec-2.m4a');
    expect(fake.deletedUris).toEqual(['file:///var/mobile/Library/Caches/Audio/rec-2.m4a']);
    expect(fake.files.size).toBe(0);

    // Deleting an already-missing file succeeds quietly.
    await expect(
      port.deleteFile?.('file:///var/mobile/Library/Caches/Audio/rec-2.m4a'),
    ).resolves.toBeUndefined();

    // Unsafe URIs are rejected before touching File.
    const beforeUnsafe = fake.constructedFileUris.length;
    await port.deleteFile?.('https://evil.example/rec.m4a');
    await port.deleteFile?.('file:///var/mobile/../escape.m4a');
    expect(fake.constructedFileUris.length).toBe(beforeUnsafe);

    // Throwing File.delete() is caught idempotently.
    const throwingFake = createFakeExpoFileSystem({
      files: { 'file:///var/mobile/Library/Caches/ExpoAudio/raced.m4a': { size: 512 } },
      throwOnDelete: true,
    });
    const throwingPort = createExpoAudioFilePort({ loadModule: async () => throwingFake.mod });
    await expect(
      throwingPort.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/raced.m4a'),
    ).resolves.toBeUndefined();

    // Legacy deleteAsync fallback (requires Paths.cache and confirmed non-directory via getInfoAsync).
    const legacyDeletes: Array<{ uri: string; idempotent?: boolean }> = [];
    const legacyPort = createExpoAudioFilePort({
      loadModule: async () => ({
        Paths: { cache: 'file:///var/mobile/Library/Caches' },
        async getInfoAsync() {
          return { exists: true, isDirectory: false };
        },
        async deleteAsync(uri, opts) {
          legacyDeletes.push({ uri, idempotent: opts?.idempotent });
        },
      }),
    });
    await legacyPort.deleteFile?.('file:///var/mobile/legacy-del.m4a');
    await legacyPort.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/legacy-del.m4a');
    expect(legacyDeletes).toEqual([
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/legacy-del.m4a', idempotent: true },
    ]);

    // Missing Paths.cache makes deleteFile a safe no-op.
    const noCacheDeletes: string[] = [];
    const noCachePort = createExpoAudioFilePort({
      loadModule: async () => ({
        async getInfoAsync() {
          return { exists: true, isDirectory: false };
        },
        async deleteAsync(uri) {
          noCacheDeletes.push(uri);
        },
      }),
    });
    await noCachePort.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/legacy-del.m4a');
    expect(noCacheDeletes).toEqual([]);
  });

  it('lists only safe audio recording files in configured recording subdirs, never scanning the cache root', async () => {
    const cacheRoot = 'file:///var/mobile/Library/Caches';
    const fake = createFakeExpoFileSystem({
      cacheRoot,
      existingDirs: [
        cacheRoot,
        `${cacheRoot}/ExpoAudio`,
        `${cacheRoot}/Audio`,
        `${cacheRoot}/ExpoAudio/nested-subdir`,
      ],
      files: {
        [`${cacheRoot}/root-clip.wav`]: { size: 100, lastModified: 1_764_700_001_000 },
        [`${cacheRoot}/stray.m4a`]: { size: 150, lastModified: null, modificationTime: null },
        [`${cacheRoot}/thumb.jpg`]: { size: 200, lastModified: 1_764_700_002_000 },
        [`${cacheRoot}/clip.mp4`]: { size: 250, lastModified: 1_764_700_002_500 },
        [`${cacheRoot}/ExpoAudio/meeting-1.m4a`]: { size: 300, lastModified: 1_764_700_003_000 },
        [`${cacheRoot}/ExpoAudio/meeting-2.caf`]: { size: 400, modificationTime: 1_764_700_004_000 },
        [`${cacheRoot}/ExpoAudio/meeting-3.aac`]: { size: 500, lastModified: null, modificationTime: null },
        [`${cacheRoot}/ExpoAudio/notes.txt`]: { size: 600, lastModified: 1_764_700_005_000 },
        [`${cacheRoot}/ExpoAudio/music.mp3`]: { size: 650, lastModified: 1_764_700_005_500 },
        [`${cacheRoot}/ExpoAudio/recording.tmp`]: { size: 700, lastModified: 1_764_700_006_000 },
        [`${cacheRoot}/ExpoAudio/nested-subdir/deep.m4a`]: { size: 800, lastModified: 1_764_700_007_000 },
        [`${cacheRoot}/Audio/android-1.m4a`]: { size: 900, lastModified: 1_764_700_008_000 },
      },
      extraEntriesByDir: {
        [`${cacheRoot}/ExpoAudio`]: [
          { uri: 'https://evil.example/remote.m4a' },
          { uri: `${cacheRoot}/ExpoAudio/meeting-1.m4a` },
        ],
      },
    });

    const beforeListDirs = fake.constructedDirUris.length;
    const beforeListFiles = fake.constructedFileUris.length;
    const port: LocalAudioFilePort = createExpoAudioFilePort({ loadModule: async () => fake.mod });
    const entries: LocalAudioFileEntry[] | undefined = await port.listFiles?.();

    expect(entries).toEqual([
      { uri: `${cacheRoot}/ExpoAudio/meeting-1.m4a`, modifiedMs: 1_764_700_003_000 },
      { uri: `${cacheRoot}/ExpoAudio/meeting-2.caf`, modifiedMs: 1_764_700_004_000 },
      { uri: `${cacheRoot}/ExpoAudio/meeting-3.aac`, modifiedMs: null },
      { uri: `${cacheRoot}/Audio/android-1.m4a`, modifiedMs: 1_764_700_008_000 },
    ]);
    expect(fake.constructedDirUris.slice(beforeListDirs)).not.toContain(cacheRoot);
    expect(fake.listedDirUris).toEqual([`${cacheRoot}/ExpoAudio`, `${cacheRoot}/Audio`]);
    const listConstructedFiles = fake.constructedFileUris.slice(beforeListFiles);
    expect(listConstructedFiles).not.toContain(`${cacheRoot}/root-clip.wav`);
    expect(listConstructedFiles).not.toContain(`${cacheRoot}/stray.m4a`);
    expect(listConstructedFiles).not.toContain(`${cacheRoot}/thumb.jpg`);
    expect(listConstructedFiles).not.toContain(`${cacheRoot}/clip.mp4`);

    const unavailablePort = createExpoAudioFilePort({ loadModule: async () => null });
    expect(await unavailablePort.listFiles?.()).toEqual([]);

    // Throwing Paths.cache getter returns [] cleanly even when Directory is present.
    const throwingListPort = createExpoAudioFilePort({
      loadModule: async () => ({
        Directory: fake.mod.Directory,
        Paths: {
          get cache(): ExpoDirectoryLike {
            throw new Error('Paths.cache is unavailable on web');
          },
        },
      }),
    });
    expect(await throwingListPort.listFiles?.()).toEqual([]);

    // Custom recordingSubdirs are deduplicated when scanning directories.
    const scannedDirs: string[] = [];
    const BaseDirectory = fake.mod.Directory;
    if (!BaseDirectory) throw new Error('Expected MockDirectory');
    class TrackingDirectory extends BaseDirectory {
      constructor(...uris: unknown[]) {
        super(...uris);
        scannedDirs.push(this.uri);
      }
    }
    const customPort = createExpoAudioFilePort({
      recordingSubdirs: ['', '.', '..', 'a/b', 'a\\b', 'ExpoAudio', 'ExpoAudio'],
      loadModule: async () => ({ ...fake.mod, Directory: TrackingDirectory }),
    });
    await customPort.listFiles?.();
    expect(scannedDirs.filter((d) => d === `${cacheRoot}/ExpoAudio`)).toHaveLength(1);
    expect(scannedDirs.some((d) => d.includes('/a/b'))).toBe(false);
  });

  it('rejects seconds-valued and implausible modified times as null while keeping valid millisecond timestamps', async () => {
    const cacheRoot = 'file:///var/mobile/Library/Caches';
    const fake = createFakeExpoFileSystem({
      cacheRoot,
      existingDirs: [cacheRoot, `${cacheRoot}/ExpoAudio`],
      files: {
        [`${cacheRoot}/ExpoAudio/seconds-last-modified.m4a`]: { size: 100, lastModified: 1_700_000_000 },
        [`${cacheRoot}/ExpoAudio/seconds-float.m4a`]: { size: 100, lastModified: 1_700_000_000.75 },
        [`${cacheRoot}/ExpoAudio/seconds-mod-time.m4a`]: { size: 100, modificationTime: 1_700_000_000 },
        [`${cacheRoot}/ExpoAudio/seconds-info-only.m4a`]: {
          size: 100,
          lastModified: null,
          modificationTime: null,
          infoModificationTime: 1_700_000_000,
        },
        [`${cacheRoot}/ExpoAudio/zero.m4a`]: { size: 100, lastModified: 0 },
        [`${cacheRoot}/ExpoAudio/negative.m4a`]: { size: 100, lastModified: -1 },
        [`${cacheRoot}/ExpoAudio/nan.m4a`]: { size: 100, lastModified: Number.NaN },
        [`${cacheRoot}/ExpoAudio/infinity.m4a`]: { size: 100, lastModified: Number.POSITIVE_INFINITY },
        [`${cacheRoot}/ExpoAudio/below-threshold.m4a`]: { size: 100, lastModified: 1e11 - 1 },
        [`${cacheRoot}/ExpoAudio/at-threshold.m4a`]: { size: 100, lastModified: 1e11 },
        [`${cacheRoot}/ExpoAudio/valid-ms.m4a`]: { size: 100, lastModified: 1_700_000_000_000 },
        [`${cacheRoot}/ExpoAudio/valid-info-ms.m4a`]: {
          size: 100,
          lastModified: null,
          modificationTime: null,
          infoModificationTime: 1_700_000_000_123,
        },
      },
    });

    const port = createExpoAudioFilePort({ loadModule: async () => fake.mod });
    const entries = await port.listFiles?.();

    expect(entries).toEqual([
      { uri: `${cacheRoot}/ExpoAudio/seconds-last-modified.m4a`, modifiedMs: null },
      { uri: `${cacheRoot}/ExpoAudio/seconds-float.m4a`, modifiedMs: null },
      { uri: `${cacheRoot}/ExpoAudio/seconds-mod-time.m4a`, modifiedMs: null },
      { uri: `${cacheRoot}/ExpoAudio/seconds-info-only.m4a`, modifiedMs: null },
      { uri: `${cacheRoot}/ExpoAudio/zero.m4a`, modifiedMs: null },
      { uri: `${cacheRoot}/ExpoAudio/negative.m4a`, modifiedMs: null },
      { uri: `${cacheRoot}/ExpoAudio/nan.m4a`, modifiedMs: null },
      { uri: `${cacheRoot}/ExpoAudio/infinity.m4a`, modifiedMs: null },
      { uri: `${cacheRoot}/ExpoAudio/below-threshold.m4a`, modifiedMs: null },
      { uri: `${cacheRoot}/ExpoAudio/at-threshold.m4a`, modifiedMs: 100_000_000_000 },
      { uri: `${cacheRoot}/ExpoAudio/valid-ms.m4a`, modifiedMs: 1_700_000_000_000 },
      { uri: `${cacheRoot}/ExpoAudio/valid-info-ms.m4a`, modifiedMs: 1_700_000_000_123 },
    ]);
  });
});

describe('Expo SDK 58 AudioModule.AudioRecorder compatibility', () => {
  it('constructs AudioModule.AudioRecorder with flattened options, sets allowsBackgroundRecording, and releases before resetting audio mode', async () => {
    const events: string[] = [];
    const audioModes: unknown[] = [];
    const ctorOptions: unknown[] = [];
    const prepareArgs: unknown[] = [];

    class MockNativeRecorder {
      uri = 'file:///var/mobile/Library/Caches/ExpoAudio/sdk58.m4a';
      constructor(options: unknown) {
        ctorOptions.push(options);
      }
      async prepareToRecordAsync(options?: unknown) {
        prepareArgs.push(options);
      }
      record() {}
      pause() {}
      async stop() {
        events.push('recorder.stop');
      }
      remove() {
        events.push('recorder.remove');
      }
      release() {
        events.push('recorder.release');
      }
    }

    const sdk58Module: ExpoAudioModuleLike = {
      async requestRecordingPermissionsAsync() {
        return { granted: true };
      },
      async setAudioModeAsync(mode) {
        audioModes.push(mode);
        events.push(`setAudioModeAsync(allowsBackgroundRecording=${String(mode.allowsBackgroundRecording)})`);
      },
      AudioModule: {
        AudioRecorder: MockNativeRecorder,
      },
    };

    const port = createAudioRecorderPort({
      loadModule: async () => sdk58Module,
      probeSizeBytes: async () => 24_576,
    });

    expect(await port.checkAvailability()).toBe(true);
    expect(await port.start({ enableBackgroundRecording: true })).toEqual({ ok: true });
    expect(audioModes[0]).toMatchObject({
      allowsRecording: true,
      playsInSilentMode: true,
      allowsBackgroundRecording: true,
      shouldPlayInBackground: true,
    });
    expect(ctorOptions[0]).toMatchObject({
      extension: '.m4a',
      sampleRate: 44100,
      audioQuality: 96,
    });
    expect(prepareArgs).toEqual([undefined]);

    const stopped = await port.stop();
    expect(stopped).toMatchObject({
      ok: true,
      asset: {
        uri: 'file:///var/mobile/Library/Caches/ExpoAudio/sdk58.m4a',
        sizeBytes: 24_576,
      },
    });
    expect(audioModes[1]).toMatchObject({
      allowsRecording: false,
      allowsBackgroundRecording: false,
      shouldPlayInBackground: false,
    });

    // Crucial Android fix: release/remove must execute strictly BEFORE setAudioModeAsync({ allowsBackgroundRecording: false }).
    const removeIdx = events.indexOf('recorder.remove');
    const releaseIdx = events.indexOf('recorder.release');
    const resetModeIdx = events.indexOf('setAudioModeAsync(allowsBackgroundRecording=false)');
    expect(removeIdx).toBeGreaterThan(-1);
    expect(releaseIdx).toBeGreaterThan(-1);
    expect(resetModeIdx).toBeGreaterThan(-1);
    expect(removeIdx).toBeLessThan(resetModeIdx);
    expect(releaseIdx).toBeLessThan(resetModeIdx);
  });

  it('handles concurrent dispose() during stop() even when reading or releasing SharedObject throws', async () => {
    const audioModes: unknown[] = [];
    const deletedUris: string[] = [];
    let released = false;
    let stopCalls = 0;
    let resolveStop!: () => void;
    let notifyEnteredStop!: () => void;
    const enteredStop = new Promise<void>((resolve) => {
      notifyEnteredStop = resolve;
    });

    const port = createAudioRecorderPort({
      loadModule: async () => ({
        async requestRecordingPermissionsAsync() {
          return { granted: true };
        },
        async setAudioModeAsync(mode) {
          audioModes.push(mode);
        },
        AudioModule: {
          AudioRecorder: class {
            get uri(): string | null {
              if (released) throw new Error('SharedObject already released');
              return 'file:///var/mobile/Library/Caches/ExpoAudio/race-stop.m4a';
            }
            async prepareToRecordAsync() {}
            record() {}
            pause() {}
            stop() {
              stopCalls += 1;
              if (stopCalls === 1) {
                notifyEnteredStop();
                return new Promise<void>((resolve) => {
                  resolveStop = resolve;
                });
              }
              return Promise.resolve();
            }
            getStatus() {
              if (released) throw new Error('SharedObject already released');
              return { url: 'file:///var/mobile/Library/Caches/ExpoAudio/race-stop.m4a' };
            }
            remove() {
              if (released) throw new Error('SharedObject already released');
            }
            release() {
              if (released) throw new Error('SharedObject already released');
              released = true;
            }
          },
        },
      }),
      filePort: {
        async deleteFile(uri) {
          deletedUris.push(uri);
        },
      },
      probeSizeBytes: async () => 16_384,
    });

    expect(await port.start({ enableBackgroundRecording: true })).toEqual({ ok: true });

    const stopPromise = port.stop();
    await enteredStop;

    const disposePromise = port.dispose();
    await expect(disposePromise).resolves.toBeUndefined();

    resolveStop();
    await expect(stopPromise).resolves.toEqual({ ok: false, reason: 'error' });
    expect(released).toBe(true);
    expect(deletedUris).toEqual(['file:///var/mobile/Library/Caches/ExpoAudio/race-stop.m4a']);
    expect(audioModes.at(-1)).toMatchObject({
      allowsRecording: false,
      allowsBackgroundRecording: false,
      shouldPlayInBackground: false,
    });
  });
});
