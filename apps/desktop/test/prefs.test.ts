// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  createDesktopPrefsController,
  createPrefsStore,
  DEFAULT_DESKTOP_PREFS,
  DEFAULT_QUICK_ADD_ACCELERATOR,
  formatAcceleratorLabel,
  prefsKeyFor,
  validateAccelerator,
  type DesktopPrefs,
  type DesktopPrefsController,
  type DesktopPrefsSessionInfo,
  type PrefsStore,
} from '../src/prefs.ts';
import type { FileIO } from '../src/token-store.ts';

function memoryIo() {
  const files = new Map<string, Uint8Array>();
  const io: FileIO = {
    read: async (path) => files.get(path) ?? null,
    write: async (path, data) => void files.set(path, data),
    remove: async (path) => void files.delete(path),
  };
  return { io, files };
}

describe('desktop prefs store', () => {
  it('defaults notifications and Quick Add hotkey to OFF per person', async () => {
    const { io } = memoryIo();
    const store = createPrefsStore({ file: 'prefs.json', io });
    const keyA = prefsKeyFor({ ludyUrl: 'https://ludy.example.vn', orgId: 'org-1', userId: 'user-a' });
    const keyB = prefsKeyFor({ ludyUrl: 'https://ludy.example.vn', orgId: 'org-1', userId: 'user-b' });

    expect(await store.get(keyA)).toEqual({
      notificationsEnabled: false,
      quickAddEnabled: false,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });
    expect(DEFAULT_DESKTOP_PREFS.notificationsEnabled).toBe(false);
    expect(DEFAULT_DESKTOP_PREFS.quickAddEnabled).toBe(false);

    await store.set(keyA, {
      notificationsEnabled: true,
      quickAddEnabled: true,
      quickAddAccelerator: 'Alt+Shift+N',
    });

    expect(await store.get(keyA)).toEqual({
      notificationsEnabled: true,
      quickAddEnabled: true,
      quickAddAccelerator: 'Alt+Shift+N',
    });
    expect(await store.get(keyB)).toEqual({
      notificationsEnabled: false,
      quickAddEnabled: false,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });
  });

  it('recovers safely from corrupted JSON or unsupported schema version', async () => {
    const { io, files } = memoryIo();
    files.set('prefs.json', Buffer.from('{bad-json', 'utf8'));
    const store = createPrefsStore({ file: 'prefs.json', io });
    expect(await store.get('k')).toEqual(DEFAULT_DESKTOP_PREFS);

    const { io: io2, files: files2 } = memoryIo();
    files2.set('prefs.json', Buffer.from(JSON.stringify({ v: 99, profiles: {} }), 'utf8'));
    const store2 = createPrefsStore({ file: 'prefs.json', io: io2 });
    expect(await store2.get('k')).toEqual(DEFAULT_DESKTOP_PREFS);
  });

  it('guards profile lookups and writes against prototype keys such as __proto__ and constructor', async () => {
    const { io, files } = memoryIo();
    const store = createPrefsStore({ file: 'prefs.json', io });

    expect(await store.get('__proto__')).toEqual(DEFAULT_DESKTOP_PREFS);
    expect(await store.get('constructor')).toEqual(DEFAULT_DESKTOP_PREFS);
    expect(await store.get('toString')).toEqual(DEFAULT_DESKTOP_PREFS);

    await store.set('__proto__', {
      notificationsEnabled: true,
      quickAddEnabled: false,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });
    expect(({} as Record<string, unknown>).notificationsEnabled).toBeUndefined();
    expect(await store.get('__proto__')).toEqual({
      notificationsEnabled: true,
      quickAddEnabled: false,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });

    const reloaded = createPrefsStore({ file: 'prefs.json', io: { ...io, read: async (p) => files.get(p) ?? null } });
    expect(await reloaded.get('__proto__')).toEqual({
      notificationsEnabled: true,
      quickAddEnabled: false,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });
    expect(await reloaded.get('constructor')).toEqual(DEFAULT_DESKTOP_PREFS);
  });

  it('serializes concurrent set() writes so neither write overlaps or drops the other profile', async () => {
    const files = new Map<string, Uint8Array>();
    const firstWriteStarted = createDeferred<void>();
    const releaseFirstWrite = createDeferred<void>();
    let activeWrites = 0;
    let maxConcurrentWrites = 0;
    let writeCalls = 0;

    const io: FileIO = {
      read: async (path) => files.get(path) ?? null,
      write: async (path, data) => {
        writeCalls += 1;
        activeWrites += 1;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
        try {
          if (writeCalls === 1) {
            firstWriteStarted.resolve();
            await releaseFirstWrite.promise;
          }
          files.set(path, data);
        } finally {
          activeWrites -= 1;
        }
      },
      remove: async (path) => void files.delete(path),
    };

    const store = createPrefsStore({ file: 'prefs.json', io });
    const keyA = prefsKeyFor({ ludyUrl: 'https://ludy.example.vn', orgId: 'org-1', userId: 'user-a' });
    const keyB = prefsKeyFor({ ludyUrl: 'https://ludy.example.vn', orgId: 'org-1', userId: 'user-b' });

    const writeA = store.set(keyA, {
      notificationsEnabled: true,
      quickAddEnabled: false,
      quickAddAccelerator: 'Control+Shift+A',
    });
    await firstWriteStarted.promise;

    const writeB = store.set(keyB, {
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'Control+Shift+B',
    });
    expect(writeCalls).toBe(1);

    releaseFirstWrite.resolve();
    await Promise.all([writeA, writeB]);

    expect(maxConcurrentWrites).toBe(1);
    expect(writeCalls).toBe(2);

    const reloaded = createPrefsStore({ file: 'prefs.json', io: { ...io, read: async (p) => files.get(p) ?? null } });
    expect(await reloaded.get(keyA)).toEqual({
      notificationsEnabled: true,
      quickAddEnabled: false,
      quickAddAccelerator: 'Control+Shift+A',
    });
    expect(await reloaded.get(keyB)).toEqual({
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'Control+Shift+B',
    });
  });

  it('does not poison cached or persisted profiles when io.write fails and recovers on subsequent writes', async () => {
    const files = new Map<string, Uint8Array>();
    let shouldFail = true;
    const io: FileIO = {
      read: async (path) => files.get(path) ?? null,
      write: async (path, data) => {
        if (shouldFail) throw new Error('ENOSPC');
        files.set(path, data);
      },
      remove: async (path) => void files.delete(path),
    };

    const store = createPrefsStore({ file: 'prefs.json', io });
    const keyA = prefsKeyFor({ ludyUrl: 'https://ludy.example.vn', orgId: 'org-1', userId: 'user-a' });
    const keyB = prefsKeyFor({ ludyUrl: 'https://ludy.example.vn', orgId: 'org-1', userId: 'user-b' });

    await expect(
      store.set(keyA, {
        notificationsEnabled: true,
        quickAddEnabled: true,
        quickAddAccelerator: 'Control+Shift+A',
      }),
    ).rejects.toThrow('ENOSPC');

    // Failed write must not leave unpersisted prefs in the in-memory cache.
    expect(await store.get(keyA)).toEqual(DEFAULT_DESKTOP_PREFS);

    // Subsequent write for another account succeeds and does not persist keyA's failed value.
    shouldFail = false;
    await store.set(keyB, {
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'Control+Shift+B',
    });
    expect(await store.get(keyA)).toEqual(DEFAULT_DESKTOP_PREFS);
    expect(await store.get(keyB)).toEqual({
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'Control+Shift+B',
    });

    const reloaded = createPrefsStore({ file: 'prefs.json', io: { ...io, read: async (p) => files.get(p) ?? null } });
    expect(await reloaded.get(keyA)).toEqual(DEFAULT_DESKTOP_PREFS);
    expect(await reloaded.get(keyB)).toEqual({
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'Control+Shift+B',
    });
  });

  it('deduplicates cold-cache loads and preserves FIFO order for concurrent Promise.all set() calls', async () => {
    const files = new Map<string, Uint8Array>();
    const readGate = createDeferred<Uint8Array | null>();
    let readCalls = 0;
    const writeKeySnapshots: string[][] = [];

    const io: FileIO = {
      read: async () => {
        readCalls += 1;
        return readGate.promise;
      },
      write: async (path, data) => {
        files.set(path, data);
        const parsed = JSON.parse(Buffer.from(data).toString('utf8')) as { profiles: Record<string, DesktopPrefs> };
        writeKeySnapshots.push(Object.keys(parsed.profiles));
      },
      remove: async (path) => void files.delete(path),
    };

    const store = createPrefsStore({ file: 'prefs.json', io });
    const keyA = prefsKeyFor({ ludyUrl: 'https://ludy.example.vn', orgId: 'org-1', userId: 'user-a' });
    const keyB = prefsKeyFor({ ludyUrl: 'https://ludy.example.vn', orgId: 'org-1', userId: 'user-b' });
    const prefsA: DesktopPrefs = { notificationsEnabled: true, quickAddEnabled: false, quickAddAccelerator: 'Control+Shift+A' };
    const prefsB: DesktopPrefs = { notificationsEnabled: false, quickAddEnabled: true, quickAddAccelerator: 'Control+Shift+B' };

    const both = Promise.all([store.set(keyA, prefsA), store.set(keyB, prefsB)]);
    readGate.resolve(null);
    await both;

    expect(readCalls).toBe(1);
    expect(writeKeySnapshots).toEqual([[keyA], [keyA, keyB]]);
    expect(await store.get(keyA)).toEqual(prefsA);
    expect(await store.get(keyB)).toEqual(prefsB);

    const reloaded = createPrefsStore({ file: 'prefs.json', io: { ...io, read: async (p) => files.get(p) ?? null } });
    expect(await reloaded.get(keyA)).toEqual(prefsA);
    expect(await reloaded.get(keyB)).toEqual(prefsB);
  });

  it('never lets a concurrent cold-cache get() overwrite cache with a stale pre-write map', async () => {
    const keyA = prefsKeyFor({ ludyUrl: 'https://ludy.example.vn', orgId: 'org-1', userId: 'user-a' });
    const oldPrefs: DesktopPrefs = { notificationsEnabled: false, quickAddEnabled: false, quickAddAccelerator: 'Control+Shift+O' };
    const newPrefs: DesktopPrefs = { notificationsEnabled: true, quickAddEnabled: true, quickAddAccelerator: 'Control+Shift+N' };
    const initialBytes = Buffer.from(JSON.stringify({ v: 1, profiles: { [keyA]: oldPrefs } }), 'utf8');

    const files = new Map<string, Uint8Array>([['prefs.json', initialBytes]]);
    const readGate = createDeferred<Uint8Array | null>();
    let readCalls = 0;

    const io: FileIO = {
      read: async () => {
        readCalls += 1;
        return readGate.promise;
      },
      write: async (path, data) => void files.set(path, data),
      remove: async (path) => void files.delete(path),
    };

    const store = createPrefsStore({ file: 'prefs.json', io });
    const readPromise = store.get(keyA);
    const writePromise = store.set(keyA, newPrefs);
    readGate.resolve(initialBytes);
    await Promise.all([readPromise, writePromise]);

    expect(readCalls).toBe(1);
    expect(await store.get(keyA)).toEqual(newPrefs);

    const reloaded = createPrefsStore({ file: 'prefs.json', io: { ...io, read: async (p) => files.get(p) ?? null } });
    expect(await reloaded.get(keyA)).toEqual(newPrefs);
  });
});

describe('validateAccelerator and formatAcceleratorLabel', () => {
  it('normalizes valid Windows and macOS shortcuts and rejects unsafe or incomplete ones', () => {
    expect(validateAccelerator('ctrl+shift+k')).toEqual({ ok: true, accelerator: 'Control+Shift+K' });
    expect(validateAccelerator('CommandOrControl + Option + n')).toEqual({ ok: true, accelerator: 'CommandOrControl+Alt+N' });
    expect(validateAccelerator('CommandOrControl+Shift+f9')).toEqual({ ok: true, accelerator: 'CommandOrControl+Shift+F9' });
    expect(validateAccelerator('K').ok).toBe(false);
    expect(validateAccelerator('Ctrl+Shift').ok).toBe(false);
    expect(validateAccelerator('Ctrl+A+B').ok).toBe(false);
    expect(validateAccelerator('').ok).toBe(false);
    expect(validateAccelerator('constructor+L').ok).toBe(false);
    expect(validateAccelerator('__proto__+L').ok).toBe(false);
    expect(validateAccelerator('toString+L').ok).toBe(false);
  });

  it('formats labels differently for macOS vs Windows', () => {
    expect(formatAcceleratorLabel('CommandOrControl+Alt+L', 'win32')).toBe('Ctrl+Alt+L');
    expect(formatAcceleratorLabel('CommandOrControl+Alt+L', 'darwin')).toBe('Cmd+Option+L');
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createDesktopPrefsController post-await settings-save race guards', () => {
  const sessionA: DesktopPrefsSessionInfo = {
    ludyUrl: 'https://ludy.example.vn',
    orgId: 'org-a',
    orgSlug: 'acme',
    userId: 'user-a',
    notesEnabled: true,
  };
  const sessionB: DesktopPrefsSessionInfo = {
    ludyUrl: 'https://ludy.example.vn',
    orgId: 'org-b',
    orgSlug: 'beta',
    userId: 'user-b',
    notesEnabled: true,
  };

  it('saves valid settings and persists quickAddEnabled=false when shortcut registration fails', async () => {
    const { io } = memoryIo();
    const store = createPrefsStore({ file: 'prefs.json', io });
    let nextShortcutError: string | null = null;
    const appliedSnapshots: DesktopPrefs[] = [];

    const controller: DesktopPrefsController<{ prefs: DesktopPrefs; activeKey: string | null }> = createDesktopPrefsController({
      store,
      applyCapabilities: () => {
        appliedSnapshots.push(controller.current());
        return { shortcutError: nextShortcutError };
      },
      buildState: (): { prefs: DesktopPrefs; activeKey: string | null } => ({
        prefs: controller.current(),
        activeKey: controller.activeKey(),
      }),
    });

    await controller.syncSession(sessionA);
    const keyA = prefsKeyFor({ ludyUrl: sessionA.ludyUrl, orgId: sessionA.orgId ?? null, userId: sessionA.userId ?? null });
    const saved = await controller.saveSettings(
      { notificationsEnabled: true, quickAddEnabled: true, quickAddAccelerator: 'ctrl+shift+k' },
      sessionA,
    );
    expect(saved).toEqual({
      ok: true,
      state: {
        prefs: { notificationsEnabled: true, quickAddEnabled: true, quickAddAccelerator: 'Control+Shift+K' },
        activeKey: keyA,
      },
    });

    nextShortcutError = 'Shortcut busy';
    const failedShortcut = await controller.saveSettings(
      { notificationsEnabled: true, quickAddEnabled: true, quickAddAccelerator: 'Alt+Shift+M' },
      sessionA,
    );
    expect(failedShortcut).toEqual({
      ok: false,
      error: 'Shortcut busy',
      state: {
        prefs: { notificationsEnabled: true, quickAddEnabled: false, quickAddAccelerator: 'Alt+Shift+M' },
        activeKey: keyA,
      },
    });
    expect(controller.current().quickAddEnabled).toBe(false);
    expect(appliedSnapshots.length).toBeGreaterThanOrEqual(4);
  });

  it('skips post-await currentPrefs mutation and capability sync when sign-out happens during prefsStore.set', async () => {
    const setGate = createDeferred<DesktopPrefs>();
    let applyCount = 0;
    let buildStateCount = 0;
    let signedOutCount = 0;

    const store: PrefsStore = {
      get: async () => ({ ...DEFAULT_DESKTOP_PREFS }),
      set: async () => setGate.promise,
    };

    const controller: DesktopPrefsController<DesktopPrefs> = createDesktopPrefsController({
      store,
      applyCapabilities: () => {
        applyCount += 1;
        return { shortcutError: null };
      },
      buildState: (): DesktopPrefs => {
        buildStateCount += 1;
        return controller.current();
      },
      onSignedOut: () => {
        signedOutCount += 1;
      },
    });

    await controller.syncSession(sessionA);
    const savePromise = controller.saveSettings(
      { notificationsEnabled: true, quickAddEnabled: true, quickAddAccelerator: 'CommandOrControl+Shift+K' },
      sessionA,
    );

    await controller.syncSession(null);
    expect(signedOutCount).toBe(1);
    expect(controller.activeKey()).toBeNull();
    expect(controller.current()).toEqual(DEFAULT_DESKTOP_PREFS);

    const applyCountBeforeResolve = applyCount;
    const buildStateBeforeResolve = buildStateCount;
    setGate.resolve({
      notificationsEnabled: true,
      quickAddEnabled: true,
      quickAddAccelerator: 'CommandOrControl+Shift+K',
    });

    const result = await savePromise;
    expect(result.ok).toBe(false);
    expect('stale' in result && result.stale).toBe(true);
    expect('state' in result).toBe(false);
    expect(controller.activeKey()).toBeNull();
    expect(controller.current()).toEqual(DEFAULT_DESKTOP_PREFS);
    expect(applyCount).toBe(applyCountBeforeResolve);
    expect(buildStateCount).toBe(buildStateBeforeResolve);
  });

  it('leaves the new account prefs untouched when switching accounts while prefsStore.set is in flight', async () => {
    const keyB = prefsKeyFor({ ludyUrl: sessionB.ludyUrl, orgId: sessionB.orgId ?? null, userId: sessionB.userId ?? null });
    const prefsB: DesktopPrefs = {
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'Alt+Shift+B',
    };
    const setGate = createDeferred<DesktopPrefs>();
    let applyCount = 0;

    const store: PrefsStore = {
      get: async (key) => (key === keyB ? { ...prefsB } : { ...DEFAULT_DESKTOP_PREFS }),
      set: async () => setGate.promise,
    };

    const controller: DesktopPrefsController<DesktopPrefs> = createDesktopPrefsController({
      store,
      applyCapabilities: () => {
        applyCount += 1;
        return { shortcutError: null };
      },
      buildState: (): DesktopPrefs => controller.current(),
    });

    await controller.syncSession(sessionA);
    const saveA = controller.saveSettings(
      { notificationsEnabled: true, quickAddEnabled: false, quickAddAccelerator: 'CommandOrControl+Shift+A' },
      sessionA,
    );

    await controller.syncSession(sessionB);
    expect(controller.activeKey()).toBe(keyB);
    expect(controller.current()).toEqual(prefsB);

    const applyCountBeforeResolve = applyCount;
    setGate.resolve({
      notificationsEnabled: true,
      quickAddEnabled: false,
      quickAddAccelerator: 'CommandOrControl+Shift+A',
    });

    const result = await saveA;
    expect(result.ok).toBe(false);
    expect('stale' in result && result.stale).toBe(true);
    expect(controller.activeKey()).toBe(keyB);
    expect(controller.current()).toEqual(prefsB);
    expect(applyCount).toBe(applyCountBeforeResolve);
  });

  it('guards both the shortcut-error fallback write and overlapping saves on the same account via saveSeq', async () => {
    const firstWrite = createDeferred<DesktopPrefs>();
    const secondWrite = createDeferred<DesktopPrefs>();
    let setCalls = 0;
    let shortcutErr: string | null = 'Busy';

    const store: PrefsStore = {
      get: async () => ({ ...DEFAULT_DESKTOP_PREFS }),
      set: async () => {
        setCalls += 1;
        return setCalls === 1 ? firstWrite.promise : secondWrite.promise;
      },
    };

    const controller: DesktopPrefsController<DesktopPrefs> = createDesktopPrefsController({
      store,
      applyCapabilities: () => ({ shortcutError: shortcutErr }),
      buildState: (): DesktopPrefs => controller.current(),
    });

    await controller.syncSession(sessionA);

    // Save 1 enters shortcut-error fallback branch and pauses in store.set.
    const save1 = controller.saveSettings(
      { notificationsEnabled: true, quickAddEnabled: true, quickAddAccelerator: 'CommandOrControl+Shift+1' },
      sessionA,
    );

    // Save 2 supersedes Save 1 on the same account and finishes first.
    shortcutErr = null;
    const save2 = controller.saveSettings(
      { notificationsEnabled: false, quickAddEnabled: true, quickAddAccelerator: 'CommandOrControl+Shift+2' },
      sessionA,
    );
    const prefs2: DesktopPrefs = {
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'CommandOrControl+Shift+2',
    };
    secondWrite.resolve(prefs2);
    expect(await save2).toEqual({ ok: true, state: prefs2 });

    // Save 1 resolves late: activePrefsKey still matches, but saveSeq is stale -> must not clobber prefs2.
    firstWrite.resolve({
      notificationsEnabled: true,
      quickAddEnabled: false,
      quickAddAccelerator: 'CommandOrControl+Shift+1',
    });
    const stale1 = await save1;
    expect(stale1.ok).toBe(false);
    expect('stale' in stale1 && stale1.stale).toBe(true);
    expect(controller.current()).toEqual(prefs2);
  });

  it('rolls back on disk write failure only when still current, and ignores failure if stale', async () => {
    const failWrite = createDeferred<DesktopPrefs>();
    const staleFailWrite = createDeferred<DesktopPrefs>();
    let setCalls = 0;
    const store: PrefsStore = {
      get: async () => ({ ...DEFAULT_DESKTOP_PREFS }),
      set: async () => {
        setCalls += 1;
        return setCalls === 1 ? failWrite.promise : staleFailWrite.promise;
      },
    };

    let applyCount = 0;
    const controller: DesktopPrefsController<DesktopPrefs> = createDesktopPrefsController({
      store,
      applyCapabilities: () => {
        applyCount += 1;
        return { shortcutError: null };
      },
      buildState: (): DesktopPrefs => controller.current(),
    });

    await controller.syncSession(sessionA);
    const savePromise = controller.saveSettings(
      { notificationsEnabled: true, quickAddEnabled: false, quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR },
      sessionA,
    );
    failWrite.reject(new Error('ENOSPC'));
    const failed = await savePromise;
    expect(failed.ok).toBe(false);
    expect('stale' in failed).toBe(false);
    expect(controller.current()).toEqual(DEFAULT_DESKTOP_PREFS);

    // If session changes before a failing write settles, do not touch the new session's state or capabilities.
    const staleSavePromise = controller.saveSettings(
      { notificationsEnabled: true, quickAddEnabled: true, quickAddAccelerator: 'CommandOrControl+Shift+K' },
      sessionA,
    );
    await controller.syncSession(sessionB);
    const applyBeforeReject = applyCount;
    staleFailWrite.reject(new Error('EIO'));
    const staleFailed = await staleSavePromise;
    expect(staleFailed.ok).toBe(false);
    expect('stale' in staleFailed && staleFailed.stale).toBe(true);
    expect(controller.activeKey()).toBe(prefsKeyFor({ ludyUrl: sessionB.ludyUrl, orgId: sessionB.orgId ?? null, userId: sessionB.userId ?? null }));
    expect(controller.current()).toEqual(DEFAULT_DESKTOP_PREFS);
    expect(applyCount).toBe(applyBeforeReject);
  });

  it('restores lastPersistedPrefs when two overlapping saves on the same account both fail disk writes', async () => {
    const persistedP0: DesktopPrefs = {
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'Control+Shift+P',
    };
    const fail1 = createDeferred<DesktopPrefs>();
    const fail2 = createDeferred<DesktopPrefs>();
    let setCalls = 0;
    const store: PrefsStore = {
      get: async () => ({ ...persistedP0 }),
      set: async () => {
        setCalls += 1;
        return setCalls === 1 ? fail1.promise : fail2.promise;
      },
    };

    const controller: DesktopPrefsController<DesktopPrefs> = createDesktopPrefsController({
      store,
      applyCapabilities: () => ({ shortcutError: null }),
      buildState: (): DesktopPrefs => controller.current(),
    });

    await controller.syncSession(sessionA);
    expect(controller.current()).toEqual(persistedP0);

    // Save 1 sets optimistic P1, then Save 2 overlaps with optimistic P2 before Save 1 settles.
    const save1 = controller.saveSettings(
      { notificationsEnabled: true, quickAddEnabled: false, quickAddAccelerator: 'Control+Shift+1' },
      sessionA,
    );
    const save2 = controller.saveSettings(
      { notificationsEnabled: true, quickAddEnabled: true, quickAddAccelerator: 'Control+Shift+2' },
      sessionA,
    );

    fail1.reject(new Error('ENOSPC-1'));
    const res1 = await save1;
    expect(res1.ok).toBe(false);
    expect('stale' in res1 && res1.stale).toBe(true);

    fail2.reject(new Error('ENOSPC-2'));
    const res2 = await save2;
    expect(res2).toEqual({
      ok: false,
      error: 'Không lưu được cài đặt.',
      state: persistedP0,
    });
    expect(controller.current()).toEqual(persistedP0);
  });

  it('rolls back to the earlier succeeded save P1 when an overlapping save2 rejects on the same account', async () => {
    const persistedP0: DesktopPrefs = {
      notificationsEnabled: false,
      quickAddEnabled: false,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    };
    const persistedP1: DesktopPrefs = {
      notificationsEnabled: true,
      quickAddEnabled: false,
      quickAddAccelerator: 'Control+Shift+1',
    };
    const optimisticP2: DesktopPrefs = {
      notificationsEnabled: true,
      quickAddEnabled: true,
      quickAddAccelerator: 'Control+Shift+2',
    };
    const write1 = createDeferred<DesktopPrefs>();
    const write2 = createDeferred<DesktopPrefs>();
    let setCalls = 0;
    const store: PrefsStore = {
      get: async () => ({ ...persistedP0 }),
      set: async () => {
        setCalls += 1;
        return setCalls === 1 ? write1.promise : write2.promise;
      },
    };

    let applyCount = 0;
    const controller: DesktopPrefsController<DesktopPrefs> = createDesktopPrefsController({
      store,
      applyCapabilities: () => {
        applyCount += 1;
        return { shortcutError: null };
      },
      buildState: (): DesktopPrefs => controller.current(),
    });

    await controller.syncSession(sessionA);
    const save1 = controller.saveSettings(persistedP1, sessionA);
    const save2 = controller.saveSettings(optimisticP2, sessionA);

    const applyBeforeSave1 = applyCount;
    write1.resolve(persistedP1);
    const res1 = await save1;
    expect(res1.ok).toBe(false);
    expect('stale' in res1 && res1.stale).toBe(true);
    // Stale save1 must not mutate currentPrefs early or trigger applyCapabilities while save2 is still in flight.
    expect(controller.current()).toEqual(optimisticP2);
    expect(applyCount).toBe(applyBeforeSave1);

    // When save2 rejects, rollback restores P1 (matching disk), not P0.
    write2.reject(new Error('ENOSPC'));
    const res2 = await save2;
    expect(res2).toEqual({
      ok: false,
      error: 'Không lưu được cài đặt.',
      state: persistedP1,
    });
    expect(controller.current()).toEqual(persistedP1);
  });
});
