// SPDX-License-Identifier: AGPL-3.0-only
// The real stream socket (#7117): undici's WebSocket on an Agent whose connect `lookup` is the egress guard, so a name is resolved and checked where the connection is made (see egress.ts) and a name that resolves to an
// address that is not a public one is refused there. The session sees a refusal as `egressRefused` on the socket and ends the run as BAD_SERVER_URL instead of reconnecting. The tests use the scripted socket of
// fake-rtms.ts; this one only needs a resolver that can be faked.
import { Agent, WebSocket } from 'undici';
import { connectLookup, type Lookup } from './egress.ts';
import type { SocketLike } from './session.ts';

export function realSocket(address: string, resolve?: Lookup): SocketLike {
  let refused = false;
  const dispatcher = new Agent({ connect: { lookup: connectLookup(() => { refused = true; }, resolve) } });
  const socket = new WebSocket(address, { dispatcher });
  let closed = false;
  const wrapped: SocketLike = {
    send: (data) => socket.send(data),
    close: () => socket.close(),
    onopen: null,
    onmessage: null,
    onclose: null,
    get egressRefused(): boolean {
      return refused;
    },
  };
  // The Agent lives as long as its one socket.
  const finish = (): void => {
    if (!closed) {
      closed = true;
      // Called inside the promise chain, so a dispatcher without close (Bun's undici shim, #2872) is caught rather than thrown from the event handler.
      void Promise.resolve()
        .then(() => dispatcher.close())
        .catch(() => undefined);
      // Once: undici fires both an error and a close event for a connection that failed.
      wrapped.onclose?.();
    }
  };
  socket.onopen = () => wrapped.onopen?.();
  // Binary frames are not part of the audio path (it is JSON text); they are dropped.
  socket.onmessage = (event) => {
    if (typeof event.data === 'string') wrapped.onmessage?.(event.data);
  };
  socket.onclose = finish;
  socket.onerror = finish;
  return wrapped;
}
