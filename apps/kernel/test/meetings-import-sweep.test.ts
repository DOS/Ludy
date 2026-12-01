// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for row-by-row platform listing validation in runMeetingsImportSweep (issue #3290).
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { MeetingPlatformAdapter, MeetingPlatformListed } from '@ludy/channel';
import { MEETING_PLATFORM_LIST_SIZE_MAX_BYTES, meetingPlatformBinding } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey } from '@ludy/kernel-runtime';
import { runMeetingsImportSweep } from '../src/meetings-import-sweep.ts';

function mockWorkerDb(dueRows: Array<{ org_id: string; connection_id: string; provider: string }>) {
  return {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: { fragments?: Array<{ sql?: string }> }) => ({
        query: node,
        sql: JSON.stringify(node),
        parameters: [],
      }),
      executeQuery: async (compiled: { sql: string }) => ({
        rows: compiled.sql.includes('meeting_platform_sync_due') ? dueRows : [],
      }),
    }),
  };
}

function makeDeps(adapter: MeetingPlatformAdapter) {
  const orgId = randomUUID();
  const connectionId = randomUUID();
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const sealed = vault.seal(JSON.stringify({ accessToken: 'tok-1' }), meetingPlatformBinding(orgId, 'zoom', 'user@example.test'));
  const executed: Array<{ command: string; input: unknown }> = [];

  const runtime = {
    appOn: async () => true,
    query: async (name: string) => {
      if (name === 'kernel.meeting_platform.credential') {
        return {
          keyId: sealed.keyId,
          envelope: sealed.envelope.toString('base64'),
          provider: 'zoom',
          externalAccount: 'user@example.test',
        };
      }
      throw new Error(`unexpected query ${name}`);
    },
    execute: async (command: string, input: unknown) => {
      executed.push({ command, input });
      return { count: 0 };
    },
  };

  return {
    orgId,
    connectionId,
    executed,
    deps: {
      runtime,
      workerDb: mockWorkerDb([{ org_id: orgId, connection_id: connectionId, provider: 'zoom' }]),
      broker: vault,
      store: { put: async () => 'g', get: async () => new Uint8Array(), delete: async () => undefined },
      adapters: { zoom: adapter },
      send: async () => undefined,
      now: () => new Date('2026-11-29T00:00:00.000Z'),
    } as unknown as Parameters<typeof runMeetingsImportSweep>[0],
  };
}

const baseAdapter = (list: MeetingPlatformAdapter['list']): MeetingPlatformAdapter => ({
  provider: 'zoom',
  hosts: [],
  list,
  prepareDownload: async () => {
    throw new Error('unused');
  },
});

const validRow = (id: string, over: Record<string, unknown> = {}): MeetingPlatformListed => ({
  id,
  title: `Meeting ${id}`,
  startedAt: '2026-11-28T10:00:00.000Z',
  lengthSeconds: 600,
  sizeBytes: 4096,
  hasAudio: true,
  hasVideo: false,
  hasTranscript: false,
  ...over,
});

describe('runMeetingsImportSweep row-by-row listing validation', () => {
  it('keeps valid rows and skips oversize or malformed rows without failing the connection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const secretTitle = 'CONFIDENTIAL_RAW_TITLE_'.padEnd(205, 'x');
      const adapter = baseAdapter(async () => [
        validRow('good-1', { call: { platform: 'zoom', id: '123456789' } }),
        validRow('bad-title', { title: secretTitle }),
        validRow('bad-neg-size', { sizeBytes: -5 }),
        validRow('bad-over-size', { sizeBytes: MEETING_PLATFORM_LIST_SIZE_MAX_BYTES + 1 }),
        validRow('bad-date', { startedAt: 'yesterday' }),
        validRow('bad-call', { call: { platform: 'zoom', id: 123 } as unknown as MeetingPlatformListed['call'] }),
        validRow('good-2'),
      ]);
      const { connectionId, executed, deps } = makeDeps(adapter);

      const done = await runMeetingsImportSweep(deps);

      expect(done).toEqual({
        handedOver: 0,
        expired: 0,
        listed: 1,
        failures: 0,
        skippedRows: 5,
        skippedCodes: {
          invalid_title: 1,
          invalid_size: 2,
          invalid_started_at: 1,
          malformed_row: 1,
        },
      });
      expect(executed).toHaveLength(1);
      expect(executed[0]?.command).toBe('kernel.meeting_platform.recording_replace');
      const replaceInput = executed[0]?.input as { connectionId: string; rows: Array<{ id: string; meetingKey?: string | null }> };
      expect(replaceInput.connectionId).toBe(connectionId);
      expect(replaceInput.rows.map((r) => r.id)).toEqual(['good-1', 'good-2']);
      expect(replaceInput.rows[0]?.meetingKey).toMatch(/^[0-9a-f]{64}$/);
      expect(replaceInput.rows[1]?.meetingKey).toBeNull();

      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(secretTitle);
      expect(logged).not.toContain('CONFIDENTIAL_RAW_TITLE');
      expect(logged).not.toContain('bad-title');
      expect(logged).toContain('invalid_title');
    } finally {
      warn.mockRestore();
    }
  });

  it('replaces with an empty list instead of sync_failed when every row on the page is invalid', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const adapter = baseAdapter(async () => [validRow('only-bad', { title: 'x'.repeat(201) })]);
      const { executed, deps } = makeDeps(adapter);

      const done = await runMeetingsImportSweep(deps);

      expect(done.listed).toBe(1);
      expect(done.failures).toBe(0);
      expect(done.skippedRows).toBe(1);
      expect(done.skippedCodes).toEqual({ invalid_title: 1 });
      expect(executed).toEqual([
        {
          command: 'kernel.meeting_platform.recording_replace',
          input: { connectionId: expect.any(String), rows: [] },
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('still records sync_failed when adapter.list returns a non-array payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const adapter = baseAdapter(async () => null as unknown as MeetingPlatformListed[]);
      const { connectionId, executed, deps } = makeDeps(adapter);

      const done = await runMeetingsImportSweep(deps);

      expect(done.listed).toBe(0);
      expect(done.failures).toBe(1);
      expect(executed).toEqual([
        {
          command: 'kernel.meeting_platform.sync_failed',
          input: { connectionId, code: 'platform_unavailable', expired: false },
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
