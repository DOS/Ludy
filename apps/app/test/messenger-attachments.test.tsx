// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Messenger thumbnail concurrency queue (#13802 Slice 2) and failed-send merge (#13911).
import { describe, expect, it, vi } from 'vitest';
import { MESSENGER_MAX_ATTACHMENTS } from '@ludy/kernel-contract';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

const { runWithThumbConcurrency } = await import('../src/components/messenger/message-attachments.tsx');
const { mergeRestoredDraftAttachments } = await import('../src/components/messenger/message-composer.tsx');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('runWithThumbConcurrency', () => {
  it('drains past cancelled waiters so a live waiter never stalls', async () => {
    const active: Array<ReturnType<typeof deferred<string>>> = [];
    const activePromises: Array<Promise<string | null>> = [];

    for (let i = 0; i < 6; i += 1) {
      const d = deferred<string>();
      active.push(d);
      activePromises.push(
        runWithThumbConcurrency(
          () => d.promise,
          () => false,
        ),
      );
    }

    const cancelledPromises: Array<Promise<string | null>> = [];
    for (let i = 0; i < 6; i += 1) {
      cancelledPromises.push(
        runWithThumbConcurrency(
          async () => {
            throw new Error('cancelled waiter must never run');
          },
          () => true,
        ),
      );
    }

    let liveRan = false;
    const livePromise = runWithThumbConcurrency(
      async () => {
        liveRan = true;
        return 'live-ok';
      },
      () => false,
    );

    // Completing just one active fetch should immediately drain past all 6 cancelled waiters and run the live one.
    active[0]!.resolve('done-0');
    expect(await activePromises[0]).toBe('done-0');
    expect(await Promise.all(cancelledPromises)).toEqual([null, null, null, null, null, null]);
    expect(await livePromise).toBe('live-ok');
    expect(liveRan).toBe(true);

    for (let i = 1; i < 6; i += 1) {
      active[i]!.resolve(`done-${i}`);
    }
    expect(await Promise.all(activePromises.slice(1))).toEqual([
      'done-1',
      'done-2',
      'done-3',
      'done-4',
      'done-5',
    ]);
  });
});

describe('mergeRestoredDraftAttachments (#13911)', () => {
  const item = (id: string, fileId?: string, status: string = 'ready') => ({
    id,
    status,
    ...(fileId ? { uploaded: { fileId } } : {}),
  });

  it('restores saved attachments when no new files were added', () => {
    const saved = [item('d1', 'f1'), item('d2', 'f2')];
    expect(mergeRestoredDraftAttachments(saved, [])).toEqual({
      merged: saved,
      dropped: [],
    });
  });

  it('merges restored and newly attached files in order up to MESSENGER_MAX_ATTACHMENTS', () => {
    const saved = [item('d1', 'f1'), item('d2', 'f2')];
    const current = [item('d3', 'f3')];
    expect(mergeRestoredDraftAttachments(saved, current)).toEqual({
      merged: [saved[0], saved[1], current[0]],
      dropped: [],
    });
  });

  it('deduplicates by draft id and case-insensitive uploaded fileId without dropping live items', () => {
    const saved = [item('d1', 'FILE-1'), item('d2', 'f2')];
    const current = [item('d1', 'FILE-1'), item('d3', 'file-1'), item('d4', 'f4')];
    expect(mergeRestoredDraftAttachments(saved, current)).toEqual({
      merged: [saved[0], saved[1], current[2]],
      dropped: [],
    });
  });

  it('keeps saved attachments first and reports overflow items in dropped', () => {
    const saved = [item('s1', 'f1'), item('s2', 'f2'), item('s3', 'f3'), item('s4', 'f4')];
    const current = [item('c1', 'f5'), item('c2', undefined, 'uploading'), item('c3', 'f7')];
    const result = mergeRestoredDraftAttachments(saved, current, MESSENGER_MAX_ATTACHMENTS);
    expect(result.merged).toHaveLength(MESSENGER_MAX_ATTACHMENTS);
    expect(result.merged.map((x) => x.id)).toEqual(['s1', 's2', 's3', 's4', 'c1']);
    expect(result.dropped.map((x) => x.id)).toEqual(['c2', 'c3']);
  });
});
