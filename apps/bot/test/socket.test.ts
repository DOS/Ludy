// SPDX-License-Identifier: AGPL-3.0-only
// The real stream socket (#7117) on undici's WebSocket with the egress guard as the connect lookup. The resolver is a fake: a name that resolves to a blocked address is refused before any connection is made, so nothing
// here reaches a network or needs DNS.
import { describe, expect, it } from 'vitest';
import { realSocket } from '../src/socket.ts';

const closing = (socket: ReturnType<typeof realSocket>): Promise<void> =>
  new Promise((resolve) => {
    socket.onclose = () => resolve();
  });

describe('the real socket', () => {
  it('refuses at connect time a name that resolves to a blocked address, and says it was the guard', async () => {
    for (const address of ['169.254.169.254', '10.0.0.5', '127.0.0.1']) {
      const socket = realSocket('wss://rtms.zoom.invalid/x', async () => [{ address, family: 4 }]);
      await closing(socket);
      expect(socket.egressRefused, address).toBe(true);
    }
  });

  it('closes without blaming the guard when the lookup itself fails', async () => {
    const socket = realSocket('wss://rtms.zoom.invalid/x', () => Promise.reject(new Error('ENOTFOUND')));
    await closing(socket);
    expect(socket.egressRefused).toBe(false);
  });
});
