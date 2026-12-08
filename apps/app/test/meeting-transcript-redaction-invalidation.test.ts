// SPDX-License-Identifier: AGPL-3.0-only
// Transcript edit, merge, speaker-rename, and word-fix mutations must not invalidate `meetings.transcript.redactCandidates`,
// which is a sensitive audit-logged scan that already refetches when the redaction dialog opens (#7525).
import { readFileSync } from 'node:fs';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { ContractRouterClient } from '@orpc/contract';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { contract } from '@ludy/kernel-contract';

const client: ContractRouterClient<typeof contract> = createORPCClient(new RPCLink({ url: 'http://localhost/api/rpc' }));
const orpc = createTanstackQueryUtils(client);

const MEETING_ID = '0190a000-0000-7000-8000-000000000001';

function seededClient() {
  const qc = new QueryClient();
  const keys = {
    get: orpc.meetings.transcript.get.queryKey({ input: { meetingId: MEETING_ID } }),
    status: orpc.meetings.transcript.status.queryKey({ input: { meetingId: MEETING_ID } }),
    redactCandidates: orpc.meetings.transcript.redactCandidates.queryKey({ input: { meetingId: MEETING_ID } }),
  };
  for (const key of Object.values(keys)) qc.setQueryData<unknown>([...key], {});
  const stale = () =>
    Object.entries(keys)
      .filter(([, key]) => qc.getQueryState(key)?.isInvalidated)
      .map(([name]) => name)
      .sort();
  return { qc, stale };
}

describe('transcript query key invalidation (#7525)', () => {
  it('parent meetings.transcript.key() is a prefix of redactCandidates (why edits must not invalidate it)', async () => {
    const { qc, stale } = seededClient();
    await qc.invalidateQueries({ queryKey: orpc.meetings.transcript.key() });
    expect(stale()).toEqual(['get', 'redactCandidates', 'status']);
  });

  it('meetings.transcript.get.key() invalidates transcript.get without touching redactCandidates or status', async () => {
    const { qc, stale } = seededClient();
    await qc.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key() });
    expect(stale()).toEqual(['get']);
  });

  it('meetings.transcript.status.key() invalidates transcript.status without touching redactCandidates or get', async () => {
    const { qc, stale } = seededClient();
    await qc.invalidateQueries({ queryKey: orpc.meetings.transcript.status.key() });
    expect(stale()).toEqual(['status']);
  });

  it('transcript edit, word-fix, and results components never invalidate the broad meetings.transcript.key() prefix', () => {
    for (const rel of [
      '../src/components/meeting-transcript.tsx',
      '../src/components/meeting-transcript-word-fix.tsx',
      '../src/components/meeting-results.tsx',
    ]) {
      const source = readFileSync(new URL(rel, import.meta.url), 'utf8');
      expect(source, rel).not.toContain('orpc.meetings.transcript.key()');
    }
  });
});
