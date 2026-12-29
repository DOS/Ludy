// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant tests for the sandboxed workspace preload Notetaker bridge (#13825).
// Self-contained under test/invariant/ with no imports outside Node, Vitest, and the preload under test.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const PRELOAD_PATH = fileURLToPath(new URL('../../src/workspace-preload.cjs', import.meta.url));
const PRELOAD_SOURCE = readFileSync(PRELOAD_PATH, 'utf8').replace(/\r\n/g, '\n');

interface PreloadApi {
  readonly resumeRecording: () => Promise<boolean>;
  readonly getNotetakerState: () => Promise<Record<string, unknown> | null>;
  readonly onNotetakerState: (cb: unknown) => () => void;
}

function loadPreload(options?: { userActive?: boolean }) {
  const emitter = new EventEmitter();
  const requiredModules: string[] = [];
  let exposedApi: unknown = null;
  const invoke = vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>(() =>
    Promise.resolve(true),
  );

  vm.runInNewContext(
    PRELOAD_SOURCE,
    {
      require: (id: string) => {
        requiredModules.push(id);
        if (id !== 'electron') throw new Error(`Unexpected require: ${id}`);
        return {
          contextBridge: {
            exposeInMainWorld: (_name: string, api: unknown) => {
              exposedApi = api;
            },
          },
          ipcRenderer: {
            send: vi.fn(),
            invoke,
            on: (ch: string, fn: (...args: unknown[]) => void) => emitter.on(ch, fn),
            removeListener: (ch: string, fn: (...args: unknown[]) => void) =>
              emitter.removeListener(ch, fn),
          },
        };
      },
      URL: globalThis.URL,
      ...(options?.userActive !== undefined
        ? { navigator: { userActivation: { isActive: options.userActive } } }
        : {}),
    },
    { filename: PRELOAD_PATH },
  );

  return {
    api: exposedApi as PreloadApi,
    invoke,
    requiredModules,
  };
}

describe('workspace preload Notetaker security invariants', () => {
  it('blocks resumeRecording when transient user activation is inactive or missing', async () => {
    const inactive = loadPreload({ userActive: false });
    expect(inactive.requiredModules).toEqual(['electron']);
    expect(Object.isFrozen(inactive.api)).toBe(true);
    expect(await inactive.api.resumeRecording()).toBe(false);
    expect(inactive.invoke).not.toHaveBeenCalled();

    const missing = loadPreload();
    expect(await missing.api.resumeRecording()).toBe(false);
    expect(missing.invoke).not.toHaveBeenCalled();

    const active = loadPreload({ userActive: true });
    expect(await active.api.resumeRecording()).toBe(true);
    expect(active.invoke).toHaveBeenCalledWith('workspace-notetaker-action', 'resumeRecording');
  });

  it('strips unexpected fields and secrets from getNotetakerState snapshots', async () => {
    const loaded = loadPreload({ userActive: true });
    loaded.invoke.mockResolvedValueOnce({
      phase: 'recording',
      elapsedMs: 1000,
      pendingRecordings: 1,
      meetingsEnabled: true,
      reconnectNeeded: false,
      canRecord: false,
      desktopSignedIn: true,
      quickAddAvailable: false,
      retryingRecordings: false,
      orgMismatch: false,
      token: 'crx_must_strip',
      meetingTitle: 'must_strip',
    });
    const state = await loaded.api.getNotetakerState();
    expect(Object.isFrozen(state)).toBe(true);
    expect(state).not.toBeNull();
    expect('token' in (state ?? {})).toBe(false);
    expect('meetingTitle' in (state ?? {})).toBe(false);
  });
});
