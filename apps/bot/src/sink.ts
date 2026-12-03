// SPDX-License-Identifier: AGPL-3.0-only
// Where the pieces go: the kernel's chunk endpoint (L4b-3, #6081), which is not built yet. This is the one place it is wired when it is: `createSink` turns the grant's opaque token into a ChunkSink that posts a piece
// and answers stored, duplicate, refused (a 401, 403, 404, 409 or 410: the grant is spent, revoked or the meeting is closed) or retry (a 429 or a 5xx or a network error). Until then it answers null, and main.ts
// stops before it opens a stream it could hand nowhere.
import type { BotGrant } from './grant.ts';
import type { ChunkSink } from './session.ts';

export function createSink(_grant: BotGrant): ChunkSink | null {
  return null;
}
