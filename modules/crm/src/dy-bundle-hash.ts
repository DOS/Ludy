// SPDX-License-Identifier: AGPL-3.0-only
// Canonical source-version hashing for Dy inbound action bundles (#9313).
import { createHash } from 'node:crypto';

export function computeInboundSourceVersion(messages: ReadonlyArray<{ id: string; body: string }>): string {
  const canonical = [...messages]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((m) => [m.id, m.body] as const);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
