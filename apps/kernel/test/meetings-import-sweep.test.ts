// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for row-by-row platform listing validation in runMeetingsImportSweep (issue #3290).
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { MeetingPlatformAdapter, MeetingPlatformListed } from '@ludy/channel';
import { MEETING_PLATFORM_LIST_SIZE_MAX_BYTES, meetingPlatformBinding } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey } from '@ludy/kernel-runtime';
import { listedPageUnusable, runMeetingsImportSweep } from '../src/meetings-import-sweep.ts';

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

  it('records sync_failed and never calls the replace when every row on the page is invalid, so the suggestions stay (#5827)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const adapter = baseAdapter(async () => [validRow('only-bad', { title: 'x'.repeat(201) }), validRow('also-bad', { startedAt: 'yesterday' })]);
      const { connectionId, executed, deps } = makeDeps(adapter);

      const done = await runMeetingsImportSweep(deps);

      expect(done.listed).toBe(0);
      expect(done.failures).toBe(1);
      expect(done.skippedRows).toBe(2);
      expect(done.skippedCodes).toEqual({ invalid_title: 1, invalid_started_at: 1 });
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

  it('fails a page of twelve rows of which seven are invalid, and keeps the good rows of one where exactly half are (#5827)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const page = (invalid: number): MeetingPlatformListed[] =>
        Array.from({ length: 12 }, (_, i) => (i < invalid ? validRow(`bad-${i}`, { startedAt: 'yesterday' }) : validRow(`good-${i}`)));

      const mostly = makeDeps(baseAdapter(async () => page(7)));
      const failed = await runMeetingsImportSweep(mostly.deps);
      expect(failed).toMatchObject({ listed: 0, failures: 1, skippedRows: 7 });
      expect(mostly.executed.map((e) => e.command)).toEqual(['kernel.meeting_platform.sync_failed']);

      const half = makeDeps(baseAdapter(async () => page(6)));
      const kept = await runMeetingsImportSweep(half.deps);
      expect(kept).toMatchObject({ listed: 1, failures: 0, skippedRows: 6 });
      expect(half.executed.map((e) => e.command)).toEqual(['kernel.meeting_platform.recording_replace']);
      const rows = (half.executed[0]?.input as { rows: Array<{ id: string }> } | undefined)?.rows ?? [];
      expect(rows).toHaveLength(6);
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

describe('listedPageUnusable', () => {
  it('is false for an empty page, a page with a bad row among good ones and a small mostly bad page', () => {
    expect(listedPageUnusable(0, 0)).toBe(false);
    expect(listedPageUnusable(7, 0)).toBe(false);
    expect(listedPageUnusable(7, 1)).toBe(false);
    // Under ten rows only a page with no usable row fails (the fixture of the first test keeps two good rows of seven).
    expect(listedPageUnusable(7, 5)).toBe(false);
    expect(listedPageUnusable(9, 8)).toBe(false);
  });

  it('is true when no row of a non-empty page is usable, whatever its size', () => {
    expect(listedPageUnusable(1, 1)).toBe(true);
    expect(listedPageUnusable(3, 3)).toBe(true);
    expect(listedPageUnusable(100, 100)).toBe(true);
  });

  it('is true when more than half of a page of ten or more is unusable, and false at exactly half', () => {
    expect(listedPageUnusable(10, 6)).toBe(true);
    expect(listedPageUnusable(10, 5)).toBe(false);
    expect(listedPageUnusable(100, 51)).toBe(true);
    expect(listedPageUnusable(100, 50)).toBe(false);
  });
});
