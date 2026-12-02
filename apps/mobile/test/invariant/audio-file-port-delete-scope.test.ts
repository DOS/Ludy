// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained invariant suite for local audio file delete containment (#5988).

import { describe, expect, it } from 'vitest';
import {
  createExpoAudioFilePort,
  type ExpoDirectoryLike,
  type ExpoFileLike,
  type ExpoFileSystemModuleLike,
} from '../../src/platform/audio-file-port.ts';

function createScopedFs(options: {
  cacheRoot: string;
  initialFiles?: readonly string[];
}) {
  const files = new Set(options.initialFiles ?? []);
  const constructedFileUris: string[] = [];
  const deletedUris: string[] = [];

  class MockFile implements ExpoFileLike {
    readonly uri: string;
    constructor(...uris: unknown[]) {
      this.uri = uris.map((part) => (typeof part === 'string' ? part : '')).join('/');
      constructedFileUris.push(this.uri);
    }
    get exists(): boolean {
      return files.has(this.uri);
    }
    get size(): number {
      return files.has(this.uri) ? 1024 : 0;
    }
    delete(): void {
      if (!files.has(this.uri)) throw new Error('Missing');
      files.delete(this.uri);
      deletedUris.push(this.uri);
    }
  }

  class MockDirectory implements ExpoDirectoryLike {
    readonly uri: string;
    constructor(...uris: unknown[]) {
      this.uri = uris
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part && typeof part === 'object' && 'uri' in part && typeof (part as { uri: unknown }).uri === 'string') {
            return (part as { uri: string }).uri;
          }
          return '';
        })
        .filter(Boolean)
        .map((seg, idx) => (idx === 0 ? seg.replace(/\/+$/, '') : seg.replace(/^\/+|\/+$/g, '')))
        .join('/');
    }
    get exists(): boolean {
      return false;
    }
    list(): (ExpoDirectoryLike | ExpoFileLike)[] {
      return [];
    }
  }

  const mod: ExpoFileSystemModuleLike = {
    File: MockFile,
    Directory: MockDirectory,
    Paths: { cache: options.cacheRoot },
  };

  return { mod, files, constructedFileUris, deletedUris };
}

describe('audio-file-port deleteFile containment invariant (#5988)', () => {
  it('deletes only direct audio files in ExpoAudio or Audio under Paths.cache and treats all other URIs as no-ops', async () => {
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
      'FILE://localhost/var/mobile/Library/Caches/Audio/localhost-clip.m4a',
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
    const rejectedBeforeModuleLoad = [
      'content://media/external/audio/1234',
      'ph://1234-5678-90AB',
      'assets-library://asset/asset.m4a',
      'https://evil.example/rec.m4a',
      'file://evil.com/var/mobile/Library/Caches/ExpoAudio/rec.m4a',
      `${cacheRoot}/ExpoAudio/../Documents/secret.m4a`,
      `${cacheRoot}/ExpoAudio/%2e%2e/Documents/secret.m4a`,
      `${cacheRoot}/ExpoAudio/./rec.m4a`,
      `${cacheRoot}/ExpoAudio/%2e/rec.m4a`,
      `${cacheRoot}/ExpoAudio/a%2fb.m4a`,
      `${cacheRoot}/ExpoAudio/a%5cb.m4a`,
      `${cacheRoot}/ExpoAudio/rec\u0000.m4a`,
    ];
    const rejectedInsideModule = [
      ...protectedFiles,
      `${cacheRoot}/ExpoAudio/rec%00.m4a`,
      `${cacheRoot}/ExpoAudio\\rec.m4a`,
      `${cacheRoot}/ExpoAudio`,
      `${cacheRoot}/ExpoAudio/`,
      `${cacheRoot}/ExpoAudio/rec.m4a/`,
      `${cacheRoot}/ExpoAudio/rec.m4a?v=1`,
      `${cacheRoot}/ExpoAudio/rec.m4a#t=5`,
    ];

    let moduleLoadCount = 0;
    const fs = createScopedFs({
      cacheRoot: `${cacheRoot}/`,
      initialFiles: [...allowedFiles, ...protectedFiles],
    });
    const port = createExpoAudioFilePort({
      loadModule: async () => {
        moduleLoadCount += 1;
        return fs.mod;
      },
    });

    for (const uri of rejectedBeforeModuleLoad) {
      await port.deleteFile?.(uri);
    }
    expect(moduleLoadCount).toBe(0);

    for (const uri of rejectedInsideModule) {
      await port.deleteFile?.(uri);
    }
    expect(fs.constructedFileUris).toEqual([]);
    expect(fs.deletedUris).toEqual([]);

    for (const uri of allowedFiles) {
      await port.deleteFile?.(uri);
    }
    expect(fs.deletedUris).toEqual(allowedFiles);
    for (const uri of protectedFiles) {
      expect(fs.files.has(uri)).toBe(true);
    }
  });

  it('normalizes iOS /private/var and /var cache root prefixes while isolating other app containers', async () => {
    const varCache = 'file:///var/mobile/Containers/Data/Application/APP-1/Library/Caches';
    const privateVarCache = 'file:///private/var/mobile/Containers/Data/Application/APP-1/Library/Caches';

    const targetPrivate = `${privateVarCache}/ExpoAudio/rec-1.m4a`;
    const otherApp = 'file:///private/var/mobile/Containers/Data/Application/OTHER-APP/Library/Caches/ExpoAudio/rec.m4a';
    const otherRoot = 'file:///private/var/other-app/Library/Caches/ExpoAudio/rec.m4a';
    const fs1 = createScopedFs({
      cacheRoot: varCache,
      initialFiles: [targetPrivate, otherApp, otherRoot],
    });
    const port1 = createExpoAudioFilePort({ loadModule: async () => fs1.mod });
    await port1.deleteFile?.(otherApp);
    await port1.deleteFile?.(otherRoot);
    expect(fs1.deletedUris).toEqual([]);

    await port1.deleteFile?.(targetPrivate);
    expect(fs1.deletedUris).toEqual([targetPrivate]);
    expect(fs1.files.has(otherApp)).toBe(true);
    expect(fs1.files.has(otherRoot)).toBe(true);

    const targetVar = `${varCache}/Audio/rec-2.m4a`;
    const fs2 = createScopedFs({
      cacheRoot: privateVarCache,
      initialFiles: [targetVar],
    });
    const port2 = createExpoAudioFilePort({ loadModule: async () => fs2.mod });
    await port2.deleteFile?.(targetVar);
    expect(fs2.deletedUris).toEqual([targetVar]);
  });

  it('fails closed in legacy deleteAsync unless getInfoAsync confirms exists === true and isDirectory === false', async () => {
    const infoChecks: string[] = [];
    const deleted: string[] = [];
    const port = createExpoAudioFilePort({
      loadModule: async () => ({
        Paths: { cache: 'file:///var/mobile/Library/Caches' },
        async getInfoAsync(uri) {
          infoChecks.push(uri);
          if (uri.endsWith('/dir-named.m4a')) {
            return { exists: true, isDirectory: true };
          }
          if (uri.endsWith('/unknown-type.m4a')) {
            return { exists: true };
          }
          if (uri.endsWith('/missing.m4a')) {
            return { exists: false, isDirectory: false };
          }
          return { exists: true, isDirectory: false };
        },
        async deleteAsync(uri) {
          deleted.push(uri);
        },
      }),
    });

    await port.deleteFile?.('file:///var/mobile/Library/Documents/secret.m4a');
    await port.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/dir-named.m4a');
    await port.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/unknown-type.m4a');
    await port.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/missing.m4a');
    await port.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/valid.m4a');

    expect(infoChecks).toEqual([
      'file:///var/mobile/Library/Caches/ExpoAudio/dir-named.m4a',
      'file:///var/mobile/Library/Caches/ExpoAudio/unknown-type.m4a',
      'file:///var/mobile/Library/Caches/ExpoAudio/missing.m4a',
      'file:///var/mobile/Library/Caches/ExpoAudio/valid.m4a',
    ]);
    expect(deleted).toEqual(['file:///var/mobile/Library/Caches/ExpoAudio/valid.m4a']);

    const noInfoDeletes: string[] = [];
    const noInfoPort = createExpoAudioFilePort({
      loadModule: async () => ({
        Paths: { cache: 'file:///var/mobile/Library/Caches' },
        async deleteAsync(uri) {
          noInfoDeletes.push(uri);
        },
      }),
    });
    await noInfoPort.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/valid.m4a');
    expect(noInfoDeletes).toEqual([]);
  });

  it('guards against throwing Paths.cache getter in both deleteFile and listFiles', async () => {
    const fileDeletes: string[] = [];
    const legacyDeletes: string[] = [];

    class MockFile implements ExpoFileLike {
      readonly uri: string;
      constructor(...uris: unknown[]) {
        this.uri = String(uris[0] ?? '');
      }
      get exists(): boolean {
        return true;
      }
      get size(): number {
        return 100;
      }
      delete(): void {
        fileDeletes.push(this.uri);
      }
    }

    class MockDirectory implements ExpoDirectoryLike {
      readonly uri = '';
      get exists(): boolean {
        return false;
      }
      list(): (ExpoDirectoryLike | ExpoFileLike)[] {
        return [];
      }
    }

    const throwingCachePort = createExpoAudioFilePort({
      loadModule: async () => ({
        File: MockFile,
        Directory: MockDirectory,
        Paths: {
          get cache(): ExpoDirectoryLike {
            throw new Error('Paths.cache is unavailable on web');
          },
        },
        async getInfoAsync() {
          return { exists: true, isDirectory: false };
        },
        async deleteAsync(uri) {
          legacyDeletes.push(uri);
        },
      }),
    });

    await expect(
      throwingCachePort.deleteFile?.('file:///var/mobile/Library/Caches/ExpoAudio/rec.m4a'),
    ).resolves.toBeUndefined();
    expect(fileDeletes).toEqual([]);
    expect(legacyDeletes).toEqual([]);
    expect(await throwingCachePort.listFiles?.()).toEqual([]);
  });

  it('sanitizes and deduplicates custom recordingSubdirs across deleteFile and listFiles', async () => {
    const cacheRoot = 'file:///var/mobile/Library/Caches';
    const valid = `${cacheRoot}/CustomDir/rec.m4a`;
    const unsafeSubdirFile = `${cacheRoot}/a/b/rec.m4a`;
    const scannedDirs: string[] = [];

    const fs = createScopedFs({
      cacheRoot,
      initialFiles: [valid, unsafeSubdirFile],
    });
    const BaseDirectory = fs.mod.Directory!;
    class TrackingDirectory extends BaseDirectory {
      constructor(...uris: unknown[]) {
        super(...uris);
        scannedDirs.push(this.uri);
      }
    }

    const port = createExpoAudioFilePort({
      recordingSubdirs: ['', '.', '..', 'a/b', 'a\\b', 'CustomDir', 'CustomDir'],
      loadModule: async () => ({ ...fs.mod, Directory: TrackingDirectory }),
    });

    await port.deleteFile?.(unsafeSubdirFile);
    await port.deleteFile?.(`${cacheRoot}/ExpoAudio/rec.m4a`);
    expect(fs.deletedUris).toEqual([]);

    await port.deleteFile?.(valid);
    expect(fs.deletedUris).toEqual([valid]);

    await port.listFiles?.();
    expect(scannedDirs).toEqual([cacheRoot, `${cacheRoot}/CustomDir`]);
  });
});
