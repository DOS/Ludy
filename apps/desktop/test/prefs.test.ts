// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  createPrefsStore,
  DEFAULT_DESKTOP_PREFS,
  DEFAULT_QUICK_ADD_ACCELERATOR,
  formatAcceleratorLabel,
  prefsKeyFor,
  validateAccelerator,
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
  });

  it('formats labels differently for macOS vs Windows', () => {
    expect(formatAcceleratorLabel('CommandOrControl+Alt+L', 'win32')).toBe('Ctrl+Alt+L');
    expect(formatAcceleratorLabel('CommandOrControl+Alt+L', 'darwin')).toBe('Cmd+Option+L');
  });
});
