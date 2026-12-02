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
    }
    get exists(): boolean {
      return existingDirs.has(this.uri.replace(/\/+$/, ''));
    }
    list(): (ExpoDirectoryLike | ExpoFileLike)[] {
      const dirKey = this.uri.replace(/\/+$/, '');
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

  return { mod, files, constructedFileUris, deletedUris, cacheRoot };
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

    // Legacy deleteAsync fallback (confined to Paths.cache recorder subfolders and non-directories).
    const legacyDeletes: Array<{ uri: string; idempotent?: boolean }> = [];
    const legacyPort = createExpoAudioFilePort({
      loadModule: async () => ({
        Paths: { cache: 'file:///var/mobile/Library/Caches' },
        async getInfoAsync(uri) {
          if (uri.endsWith('/dir-named.m4a')) {
            return { exists: true, isDirectory: true };
          }
          if (uri.endsWith('/missing.m4a')) {
            return { exists: false };
          }
          return { exists: true, isDirectory: false };
        },
        async deleteAsync(uri, opts) {
          legacyDeletes.push({ uri, idempotent: opts?.idempotent });
        },
      }),
    });
    await legacyPort.deleteFile?.('file:///var/mobile/legacy-del.m4a');
    await legacyPort.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/dir-named.m4a');
    await legacyPort.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/missing.m4a');
    await legacyPort.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/legacy-del.m4a');
    expect(legacyDeletes).toEqual([
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/legacy-del.m4a', idempotent: true },
    ]);

    // Legacy deleteAsync without getInfoAsync skips deletion so directories can never be deleted recursively.
    const noInfoDeletes: string[] = [];
    const noInfoPort = createExpoAudioFilePort({
      loadModule: async () => ({
        Paths: { cache: 'file:///var/mobile/Library/Caches' },
        async deleteAsync(uri) {
          noInfoDeletes.push(uri);
        },
      }),
    });
    await noInfoPort.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/legacy-del.m4a');
    expect(noInfoDeletes).toEqual([]);

    // Missing or throwing Paths.cache makes deleteFile (and listFiles) a safe no-op.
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

    const throwingCacheDeletes: string[] = [];
    const throwingCachePort = createExpoAudioFilePort({
      loadModule: async () => ({
        Paths: {
          get cache(): ExpoDirectoryLike {
            throw new Error('Paths.cache is unavailable on web');
          },
        },
        async getInfoAsync() {
          return { exists: true, isDirectory: false };
        },
        async deleteAsync(uri) {
          throwingCacheDeletes.push(uri);
        },
      }),
    });
    await expect(
      throwingCachePort.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/legacy-del.m4a'),
    ).resolves.toBeUndefined();
    expect(throwingCacheDeletes).toEqual([]);
    expect(await throwingCachePort.listFiles?.()).toEqual([]);
  });

  it('confines deleteFile to recorder audio files directly inside ExpoAudio or Audio under cache root', async () => {
    const cacheRoot = 'file:///var/mobile/Library/Caches';
    const allowedFiles = [
      `${cacheRoot}/ExpoAudio/rec.m4a`,
      `${cacheRoot}/ExpoAudio/rec.mp4`,
      `${cacheRoot}/ExpoAudio/rec.aac`,
      `${cacheRoot}/ExpoAudio/rec.wav`,
      `${cacheRoot}/Audio/rec.caf`,
      `${cacheRoot}/Audio/rec.3gp`,
      `${cacheRoot}/Audio/rec.mp3`,
      `${cacheRoot}/Audio/rec.ogg`,
      `${cacheRoot}/Audio/rec.webm`,
      `${cacheRoot}/ExpoAudio/UPPER.M4A`,
      `${cacheRoot}/%45xpoAudio/my%20clip.m4a`,
      `FILE://localhost/var/mobile/Library/Caches/Audio/localhost-clip.m4a`,
    ];
    const protectedFiles = [
      'file:///var/mobile/Library/Documents/foo.m4a',
      'file:///var/mobile/Library/Documents/ExpoAudio/foo.m4a',
      `${cacheRoot}/stray.m4a`,
      `${cacheRoot}/ExpoAudio/nested/deep.m4a`,
      `${cacheRoot}/ExpoAudioExtra/rec.m4a`,
      'file:///var/mobile/Library/Caches2/ExpoAudio/rec.m4a',
      `${cacheRoot}/audio/lowercase.m4a`,
      `${cacheRoot}/ExpoAudio/queue.json`,
      `${cacheRoot}/ExpoAudio/notes.txt`,
      `${cacheRoot}/ExpoAudio/store.db`,
      `${cacheRoot}/Audio/photo.jpg`,
      `${cacheRoot}/ExpoAudio/.m4a`,
    ];
    const files: Record<string, MockStoredFile> = {};
    for (const uri of [...allowedFiles, ...protectedFiles]) {
      files[uri] = { size: 1024 };
    }

    const fake = createFakeExpoFileSystem({
      cacheRoot: `${cacheRoot}/`,
      files,
    });
    const port = createExpoAudioFilePort({ loadModule: async () => fake.mod });

    const beforeBlocked = fake.constructedFileUris.length;
    for (const uri of [
      ...protectedFiles,
      'content://media/external/audio/1234',
      'ph://1234-5678-90AB',
      'assets-library://asset/asset.m4a',
      `${cacheRoot}/ExpoAudio/../Documents/secret.m4a`,
      `${cacheRoot}/ExpoAudio/%2e%2e/Documents/secret.m4a`,
      `${cacheRoot}/ExpoAudio/./rec.m4a`,
      `${cacheRoot}/ExpoAudio/a%2fb.m4a`,
      `${cacheRoot}/ExpoAudio`,
      `${cacheRoot}/ExpoAudio/`,
      `${cacheRoot}/ExpoAudio/rec.m4a/`,
      `${cacheRoot}/ExpoAudio/rec.m4a?v=1`,
      `${cacheRoot}/ExpoAudio/rec.m4a#t=5`,
    ]) {
      await port.deleteFile?.(uri);
    }
    expect(fake.constructedFileUris.length).toBe(beforeBlocked);
    expect(fake.deletedUris).toEqual([]);

    for (const uri of allowedFiles) {
      await port.deleteFile?.(uri);
    }
    expect(fake.deletedUris).toEqual(allowedFiles);
    for (const uri of protectedFiles) {
      expect(fake.files.has(uri)).toBe(true);
    }
  });

  it('treats iOS /private/var and /var cache root prefixes as equivalent while rejecting other containers', async () => {
    const varCache = 'file:///var/mobile/Containers/Data/Application/APP-1/Library/Caches';
    const privateVarCache = 'file:///private/var/mobile/Containers/Data/Application/APP-1/Library/Caches';

    const varTarget = `${privateVarCache}/ExpoAudio/rec-1.m4a`;
    const otherApp = 'file:///private/var/mobile/Containers/Data/Application/OTHER-APP/Library/Caches/ExpoAudio/rec.m4a';
    const otherRoot = 'file:///private/var/other-app/Library/Caches/ExpoAudio/rec.m4a';
    const fake1 = createFakeExpoFileSystem({
      cacheRoot: varCache,
      files: {
        [varTarget]: { size: 1024 },
        [otherApp]: { size: 1024 },
        [otherRoot]: { size: 1024 },
      },
    });
    const port1 = createExpoAudioFilePort({ loadModule: async () => fake1.mod });
    await port1.deleteFile?.(otherApp);
    await port1.deleteFile?.(otherRoot);
    expect(fake1.deletedUris).toEqual([]);

    await port1.deleteFile?.(varTarget);
    expect(fake1.deletedUris).toEqual([varTarget]);
    expect(fake1.files.has(otherApp)).toBe(true);
    expect(fake1.files.has(otherRoot)).toBe(true);

    const privateTarget = `${varCache}/Audio/rec-2.m4a`;
    const fake2 = createFakeExpoFileSystem({
      cacheRoot: privateVarCache,
      files: {
        [privateTarget]: { size: 2048 },
      },
    });
    const port2 = createExpoAudioFilePort({ loadModule: async () => fake2.mod });
    await port2.deleteFile?.(privateTarget);
    expect(fake2.deletedUris).toEqual([privateTarget]);
  });

  it('lists only safe audio recording files in cache and recording subdirs, skipping subdirs and non-audio files', async () => {
    const cacheRoot = 'file:///var/mobile/Library/Caches';
    const fake = createFakeExpoFileSystem({
      cacheRoot,
      existingDirs: [
        cacheRoot,
        `${cacheRoot}/ExpoAudio`,
        `${cacheRoot}/ExpoAudio/nested-subdir`,
      ],
      files: {
        [`${cacheRoot}/root-clip.wav`]: { size: 100, lastModified: 1_764_700_001_000 },
        [`${cacheRoot}/photo.jpg`]: { size: 200, lastModified: 1_764_700_002_000 },
        [`${cacheRoot}/ExpoAudio/meeting-1.m4a`]: { size: 300, lastModified: 1_764_700_003_000 },
        [`${cacheRoot}/ExpoAudio/meeting-2.caf`]: { size: 400, modificationTime: 1_764_700_004_000 },
        [`${cacheRoot}/ExpoAudio/meeting-3.aac`]: { size: 500, lastModified: null, modificationTime: null },
        [`${cacheRoot}/ExpoAudio/notes.txt`]: { size: 600, lastModified: 1_764_700_005_000 },
        [`${cacheRoot}/ExpoAudio/recording.tmp`]: { size: 700, lastModified: 1_764_700_006_000 },
        [`${cacheRoot}/ExpoAudio/nested-subdir/deep.m4a`]: { size: 800, lastModified: 1_764_700_007_000 },
      },
      extraEntriesByDir: {
        [`${cacheRoot}/ExpoAudio`]: [
          { uri: 'https://evil.example/remote.m4a' },
          { uri: `${cacheRoot}/ExpoAudio/meeting-1.m4a` },
        ],
      },
    });

    const port: LocalAudioFilePort = createExpoAudioFilePort({ loadModule: async () => fake.mod });
    const entries: LocalAudioFileEntry[] | undefined = await port.listFiles?.();

    expect(entries).toEqual([
      { uri: `${cacheRoot}/root-clip.wav`, modifiedMs: 1_764_700_001_000 },
      { uri: `${cacheRoot}/ExpoAudio/meeting-1.m4a`, modifiedMs: 1_764_700_003_000 },
      { uri: `${cacheRoot}/ExpoAudio/meeting-2.caf`, modifiedMs: 1_764_700_004_000 },
      { uri: `${cacheRoot}/ExpoAudio/meeting-3.aac`, modifiedMs: null },
    ]);

    const unavailablePort = createExpoAudioFilePort({ loadModule: async () => null });
    expect(await unavailablePort.listFiles?.()).toEqual([]);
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
