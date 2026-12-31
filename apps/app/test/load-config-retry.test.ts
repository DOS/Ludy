// SPDX-License-Identifier: AGPL-3.0-only
// loadConfig() rides out a short server restart and fails at once on a permanent answer (#14108).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const CONFIG = { authUrl: 'https://auth.example.test', authAnonKey: null, modules: ['kernel'] };
const ok = () => new Response(JSON.stringify(CONFIG), { status: 200 });
const status = (code: number) => () => new Response('', { status: code });
const networkError = () => {
  throw new TypeError('Failed to fetch');
};

// Answers in order; the last one repeats.
function server(...answers: Array<() => Response>) {
  let call = 0;
  return vi.fn<typeof fetch>(async () => (answers[Math.min(call++, answers.length - 1)] as () => Response)());
}

describe('loadConfig retry (#14108)', () => {
  let loadConfig: typeof import('../src/lib/auth.ts').loadConfig;
  const sleep = vi.fn(async (_ms: number) => {});

  beforeEach(async () => {
    vi.resetModules();
    sleep.mockClear();
    ({ loadConfig } = await import('../src/lib/auth.ts'));
  });

  it.each([
    ['429', status(429)],
    ['502', status(502)],
    ['503', status(503)],
    ['504', status(504)],
    ['a network failure', networkError],
  ])('succeeds when a retry after %s answers 200', async (_label, failure) => {
    const fetchImpl = server(failure, ok);
    await expect(loadConfig({ fetchImpl, sleep })).resolves.toEqual(CONFIG);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]?.[1]?.cache).toBe('no-store');
    expect(sleep.mock.calls).toEqual([[800]]);
  });

  it('backs off 800, 1600 and 3200 ms, then fails, and keeps no failed answer', async () => {
    const down = server(status(502), networkError, status(503));
    await expect(loadConfig({ fetchImpl: down, sleep })).rejects.toThrow();
    expect(down).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls).toEqual([[800], [1600], [3200]]);

    const up = server(ok);
    await expect(loadConfig({ fetchImpl: up, sleep })).resolves.toEqual(CONFIG);
    expect(up).toHaveBeenCalledTimes(1);
    // The good answer is kept.
    await loadConfig({ fetchImpl: up, sleep });
    expect(up).toHaveBeenCalledTimes(1);
  });

  it.each([400, 401, 403, 404, 422, 500])('does not retry %i', async (code) => {
    const fetchImpl = server(status(code), ok);
    await expect(loadConfig({ fetchImpl, sleep })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not retry a 200 answer that is not JSON', async () => {
    const fetchImpl = server(() => new Response('<html></html>', { status: 200 }), ok);
    await expect(loadConfig({ fetchImpl, sleep })).rejects.toThrow(SyntaxError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(['null', '{"error":"maintenance"}'])('refuses and does not keep a 200 answer that is not a config: %s', async (body) => {
    const fetchImpl = server(() => new Response(body, { status: 200 }), ok);
    await expect(loadConfig({ fetchImpl, sleep })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(loadConfig({ fetchImpl, sleep })).resolves.toEqual(CONFIG);
  });

  it('gives up a request that hangs, without trying again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fetchImpl = vi.fn<typeof fetch>(
        (_input, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))),
      );
      const failed = expect(loadConfig({ fetchImpl, sleep })).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops at maxAttempts', async () => {
    const fetchImpl = server(networkError);
    await expect(loadConfig({ fetchImpl, sleep, maxAttempts: 2 })).rejects.toThrow(TypeError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
