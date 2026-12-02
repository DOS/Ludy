// SPDX-License-Identifier: AGPL-3.0-only
// The background worker restricts chrome.storage.local to trusted contexts at startup, so the bearer token cannot be read
// from a content-script context (#5854); a failure never stops the worker and never logs storage content.
import { afterEach, describe, expect, it, vi } from 'vitest';

async function startWorker(setAccessLevel: unknown): Promise<{ listeners: number }> {
  vi.resetModules();
  let listeners = 0;
  vi.stubGlobal('navigator', { language: 'vi-VN' });
  vi.stubGlobal('chrome', {
    i18n: { getUILanguage: () => 'vi' },
    runtime: {
      id: 'test-ext-id',
      onMessage: {
        addListener: () => {
          listeners += 1;
        },
      },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => undefined,
        remove: async () => undefined,
        ...(setAccessLevel !== undefined ? { setAccessLevel } : {}),
      },
    },
  });
  await import('../src/background.ts');
  // Let the startup call and its rejection handler settle.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { listeners };
}

describe('background worker storage access level (#5854)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sets storage.local to trusted contexts once at startup', async () => {
    const setAccessLevel = vi.fn(async (_options: { accessLevel: string }) => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { listeners } = await startWorker(setAccessLevel);
    expect(setAccessLevel).toHaveBeenCalledTimes(1);
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
    expect(warn).not.toHaveBeenCalled();
    expect(listeners).toBe(1);
  });

  it('survives a rejection, logging only the error name and never its message', async () => {
    const failure = Object.assign(new Error('crx_secret_token_value'), { name: 'AccessLevelError' });
    const setAccessLevel = vi.fn(async (_options: { accessLevel: string }) => {
      throw failure;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { listeners } = await startWorker(setAccessLevel);
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain('AccessLevelError');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('crx_secret_token_value');
    expect(listeners).toBe(1);
  });

  it('survives a browser without the call (it throws synchronously or is missing)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const thrower = vi.fn(() => {
      throw new TypeError('not a function');
    });
    expect((await startWorker(thrower)).listeners).toBe(1);
    expect((await startWorker(undefined)).listeners).toBe(1);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
