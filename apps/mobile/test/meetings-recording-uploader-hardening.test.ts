// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of the mobile meeting recording uploader (#10895): stale-session onKernelError fencing, bounded Retry-After,
// listener isolation, finite size/length guards, safe presigned fields, normalized scope keys and resilient sign-out cleanup.
import type { LudyClient } from '@ludy/client';
import { describe, expect, it } from 'vitest';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import { DIRECT_MEETING_UPLOAD_MAX_BYTES } from '../src/screens/meetings/recording-model.ts';
import type {
  MeetingRecordingQueueStore,
  MeetingRecordingScope,
  QueuedMeetingRecording,
} from '../src/screens/meetings/recording-queue.ts';
import {
  MAX_RETRY_AFTER_SECONDS,
  createMeetingRecordingController,
  parseRetryAfterSeconds,
  uploadMeetingRecordingToServer,
  type MeetingRecordingUploadDeps,
} from '../src/screens/meetings/recording-uploader.ts';
import { SERVER, jsonResponse, nodeCrypto } from './helpers.ts';

const SCOPE: MeetingRecordingScope = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: 'acme-vn',
  userId: 'user-1',
};
const MEETING_ID = '00000000-0000-4000-8000-000000000701';
const FILE_ID = '00000000-0000-4000-8000-000000000801';
const PROJECT_ID = '00000000-0000-4000-8000-000000000901';
const AUDIO = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);
const NOW = 1_764_700_000_000;

function item(overrides: Partial<QueuedMeetingRecording> = {}): QueuedMeetingRecording {
  return {
    id: 'rec-1',
    idempotencyKey: 'idem-1',
    title: 'Họp giao ban',
    language: 'vi',
    visibility: 'attendees',
    consentMethod: 'told_at_start',
    consentNoticeVersion: '1',
    consentConfirmed: true,
    filename: 'meeting-1.m4a',
    mimeType: 'audio/mp4',
    sizeBytes: AUDIO.byteLength,
    lengthSeconds: 120,
    uri: 'file:///var/mobile/meeting-1.m4a',
    status: 'uploading',
    attempts: 0,
    nextRetryAt: null,
    retryable: true,
    lastErrorCode: null,
    serverMeetingId: MEETING_ID,
    serverFileId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const blobPort: ReceiptBlobPort = {
  async readBytes() {
    return AUDIO;
  },
};

function deps(overrides: Partial<MeetingRecordingUploadDeps> = {}): MeetingRecordingUploadDeps {
  return {
    createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient,
    fetchFn: async () => jsonResponse(200, { fileId: FILE_ID }),
    getAccessToken: async () => 'token-valid',
    blobPort,
    now: () => NOW,
    getServerConfig: async () => ({ uploads: 'direct', aiEnabled: false }),
    ...overrides,
  };
}

function withRetryAfter(value: string): Response {
  return new Response(null, { status: 503, headers: { 'retry-after': value } });
}

describe('onKernelError stale-session fencing (#10895)', () => {
  it('never fires onKernelError for a 401 whose error body resolves after the session switched', async () => {
    let active = true;
    const kernelErrors: unknown[] = [];
    const outcome = await uploadMeetingRecordingToServer(
      deps({
        fetchFn: async () => {
          const body = {
            json: async () => {
              active = false;
              return { code: 'UNAUTHORIZED' };
            },
          };
          return Object.assign(new Response(null, { status: 401 }), body);
        },
        onKernelError: (error) => kernelErrors.push(error),
      }),
      { scope: SCOPE, item: item(), memoryBytes: AUDIO, isActive: () => active },
    );
    expect(outcome).toEqual({ ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null });
    expect(kernelErrors).toEqual([]);
  });

  it('does not fire onKernelError when a create RPC rejects after the session switched', async () => {
    let active = true;
    const kernelErrors: unknown[] = [];
    const outcome = await uploadMeetingRecordingToServer(
      deps({
        createClient: () =>
          ({
            meetings: {
              create: async () => {
                active = false;
                throw Object.assign(new Error('unauthorized'), { status: 401, code: 'UNAUTHORIZED' });
              },
            },
          }) as unknown as LudyClient,
        onKernelError: (error) => kernelErrors.push(error),
      }),
      { scope: SCOPE, item: item({ serverMeetingId: null }), memoryBytes: AUDIO, isActive: () => active },
    );
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.kind).toBe('stale');
    expect(kernelErrors).toEqual([]);
  });

  it('isolates a throwing onKernelError so the auth outcome is still returned', async () => {
    const outcome = await uploadMeetingRecordingToServer(
      deps({
        fetchFn: async () => jsonResponse(401, { code: 'UNAUTHORIZED' }),
        onKernelError: () => {
          throw new Error('handler blew up');
        },
      }),
      { scope: SCOPE, item: item(), memoryBytes: AUDIO, isActive: () => true },
    );
    expect(outcome).toMatchObject({ ok: false, kind: 'auth' });
  });

  it('stops between create fallbacks once the session is no longer active', async () => {
    let active = true;
    let createCalls = 0;
    const outcome = await uploadMeetingRecordingToServer(
      deps({
        createClient: () =>
          ({
            meetings: {
              create: async () => {
                createCalls += 1;
                active = false;
                throw Object.assign(new Error('gone'), { status: 404, code: 'PROJECT_LINK_UNAVAILABLE' });
              },
            },
          }) as unknown as LudyClient,
      }),
      {
        scope: SCOPE,
        item: item({ serverMeetingId: null, projectId: PROJECT_ID }),
        memoryBytes: AUDIO,
        isActive: () => active,
      },
    );
    expect(createCalls).toBe(1);
    expect(outcome).toEqual({ ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null });
  });
});

describe('parseRetryAfterSeconds (#10895)', () => {
  it('accepts delta-seconds and clamps extreme values to a day', () => {
    expect(parseRetryAfterSeconds(withRetryAfter('120'), NOW)).toBe(120);
    expect(parseRetryAfterSeconds(withRetryAfter('1.2'), NOW)).toBe(2);
    expect(parseRetryAfterSeconds(withRetryAfter('99999999999'), NOW)).toBe(MAX_RETRY_AFTER_SECONDS);
    expect(MAX_RETRY_AFTER_SECONDS).toBe(86_400);
  });

  it('accepts an HTTP-date relative to now and clamps it', () => {
    const in90s = new Date(NOW + 90_000).toUTCString();
    expect(parseRetryAfterSeconds(withRetryAfter(in90s), NOW)).toBe(90);
    const nextYear = new Date(NOW + 365 * 86_400_000).toUTCString();
    expect(parseRetryAfterSeconds(withRetryAfter(nextYear), NOW)).toBe(MAX_RETRY_AFTER_SECONDS);
    const past = new Date(NOW - 60_000).toUTCString();
    expect(parseRetryAfterSeconds(withRetryAfter(past), NOW)).toBeNull();
  });

  it('rejects negative, non-finite and malformed values', () => {
    for (const raw of ['-5', '0', 'Infinity', 'NaN', '0x10', '1e9', 'soon', '   ']) {
      expect(parseRetryAfterSeconds(withRetryAfter(raw), NOW)).toBeNull();
    }
    expect(parseRetryAfterSeconds(new Response(null, { status: 503 }), NOW)).toBeNull();
  });

  it('carries the clamped value on a transient upload outcome', async () => {
    const outcome = await uploadMeetingRecordingToServer(
      deps({ fetchFn: async () => withRetryAfter('9999999') }),
      { scope: SCOPE, item: item(), memoryBytes: AUDIO, isActive: () => true },
    );
    expect(outcome).toMatchObject({ ok: false, kind: 'transient', retryAfterSeconds: MAX_RETRY_AFTER_SECONDS });
  });
});

describe('finite size and length guards (#10895)', () => {
  it('refuses NaN and Infinity stream sizes instead of uploading them', async () => {
    let fetchCalls = 0;
    const base = deps({
      streamLocalFileInFormData: true,
      fetchFn: async () => {
        fetchCalls += 1;
        return jsonResponse(200, { fileId: FILE_ID });
      },
    });
    const nan = await uploadMeetingRecordingToServer(base, {
      scope: SCOPE,
      item: item({ sizeBytes: Number.NaN }),
      memoryBytes: null,
      isActive: () => true,
    });
    expect(nan).toMatchObject({ ok: false, kind: 'permanent', code: 'EMPTY_FILE' });
    const inf = await uploadMeetingRecordingToServer(base, {
      scope: SCOPE,
      item: item({ sizeBytes: Number.POSITIVE_INFINITY }),
      memoryBytes: null,
      isActive: () => true,
    });
    expect(inf).toMatchObject({ ok: false, kind: 'permanent', code: 'TOO_LARGE' });
    expect(fetchCalls).toBe(0);
  });

  it('never serializes a non-finite lengthSeconds', async () => {
    const createPayloads: Array<Record<string, unknown>> = [];
    const forms: FormData[] = [];
    const outcome = await uploadMeetingRecordingToServer(
      deps({
        createClient: () =>
          ({
            meetings: {
              create: async (payload: Record<string, unknown>) => {
                createPayloads.push(payload);
                return { meetingId: MEETING_ID };
              },
            },
          }) as unknown as LudyClient,
        fetchFn: async (_input, init) => {
          forms.push(init?.body as FormData);
          return jsonResponse(200, { fileId: FILE_ID });
        },
      }),
      {
        scope: SCOPE,
        item: item({ serverMeetingId: null, lengthSeconds: Number.POSITIVE_INFINITY }),
        memoryBytes: AUDIO,
        isActive: () => true,
      },
    );
    expect(outcome).toMatchObject({ ok: true, fileId: FILE_ID });
    expect(createPayloads).toHaveLength(1);
    expect('lengthSeconds' in (createPayloads[0] ?? {})).toBe(false);
    expect(forms[0]?.get('lengthSeconds')).toBeNull();
  });
});

describe('presigned field safety (#10895)', () => {
  async function stagedWithFields(fields: Record<string, unknown>) {
    const urls: string[] = [];
    const outcome = await uploadMeetingRecordingToServer(
      deps({
        getServerConfig: async () => ({ uploads: 'presigned', aiEnabled: false }),
        streamLocalFileInFormData: true,
        fetchFn: async (input) => {
          const url = String(input);
          urls.push(url);
          if (url === `${SERVER}/api/files/uploads`) {
            return jsonResponse(200, { uploadId: 'up-1', url: 'https://s3.example.test/bucket', fields });
          }
          if (url === 'https://s3.example.test/bucket') return new Response(null, { status: 204 });
          return jsonResponse(200, { fileId: FILE_ID });
        },
      }),
      {
        scope: SCOPE,
        item: item({ sizeBytes: DIRECT_MEETING_UPLOAD_MAX_BYTES + 64 }),
        memoryBytes: null,
        isActive: () => true,
      },
    );
    return { outcome, urls };
  }

  it('refuses a grant that shadows the reserved file field', async () => {
    const { outcome, urls } = await stagedWithFields({ key: 'k', FILE: 'evil' });
    expect(outcome).toMatchObject({ ok: false, code: 'INVALID_GRANT' });
    expect(urls).toEqual([`${SERVER}/api/files/uploads`]);
  });

  it('refuses CR, LF or NUL in field names or values', async () => {
    for (const fields of [{ 'key\r\nX': 'v' }, { key: 'a\nb' }, { key: 'a\0b' }]) {
      const { outcome, urls } = await stagedWithFields(fields);
      expect(outcome).toMatchObject({ ok: false, code: 'INVALID_GRANT' });
      expect(urls).toEqual([`${SERVER}/api/files/uploads`]);
    }
  });

  it('still uploads with ordinary fields', async () => {
    const { outcome, urls } = await stagedWithFields({ key: 'staging/1', policy: 'abc' });
    expect(outcome).toMatchObject({ ok: true, fileId: FILE_ID });
    expect(urls).toContain('https://s3.example.test/bucket');
  });
});

function fakeStore(overrides: Partial<MeetingRecordingQueueStore> = {}) {
  const cleared: string[] = [];
  let loads = 0;
  const store = {
    epoch: () => 0,
    load: async () => {
      loads += 1;
      // Slow enough that a second drain call overlaps the first.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return [] as QueuedMeetingRecording[];
    },
    update: async () => ({ saved: false, items: [], result: undefined }),
    snapshot: async () => ({ readable: true, names: [] }),
    markScopeForRecovery: () => undefined,
    getMemoryBytes: () => null,
    putMemoryBytes: () => undefined,
    deleteMemoryBytes: () => undefined,
    listScopes: async () => [SCOPE],
    clearScope: async (scope: { orgId: string }) => {
      cleared.push(`scope:${scope.orgId}`);
    },
    clear: async () => {
      cleared.push('all');
    },
    ...overrides,
  } as unknown as MeetingRecordingQueueStore;
  return { store, cleared, loads: () => loads };
}

function controllerWith(store: MeetingRecordingQueueStore) {
  return createMeetingRecordingController({
    ...deps(),
    store,
    crypto: nodeCrypto,
    deleteLocalFile: async () => undefined,
  });
}

describe('controller listener isolation, scope keys and sign-out cleanup (#10895)', () => {
  it('keeps notifying the other listeners when one throws', () => {
    const { store } = fakeStore();
    const controller = controllerWith(store);
    const calls: string[] = [];
    controller.subscribe(() => {
      calls.push('a');
      throw new Error('listener a failed');
    });
    controller.subscribe(() => calls.push('b'));
    expect(() => controller.refresh()).not.toThrow();
    expect(calls).toEqual(['a', 'b']);
  });

  it('snapshots listeners so one unsubscribing another mid-emit does not skip it', () => {
    const { store } = fakeStore();
    const controller = controllerWith(store);
    const calls: string[] = [];
    let unsubscribeB: () => void = () => undefined;
    controller.subscribe(() => {
      calls.push('a');
      unsubscribeB();
    });
    unsubscribeB = controller.subscribe(() => calls.push('b'));
    controller.refresh();
    expect(calls).toEqual(['a', 'b']);
    controller.refresh();
    expect(calls).toEqual(['a', 'b', 'a']);
  });

  it('shares one drain across trailing-slash and UUID-casing spellings of the same scope', async () => {
    const { store } = fakeStore();
    const controller = controllerWith(store);
    const first = controller.drain(SCOPE, { isOffline: true });
    expect(controller.isBusy()).toBe(true);
    const second = controller.drain(
      { ...SCOPE, serverUrl: `${SERVER}/`, orgId: ` ${SCOPE.orgId.toUpperCase()} `, userId: ` ${SCOPE.userId} ` },
      { isOffline: true },
    );
    expect(second).toBe(first);
    // A non-UUID user id keeps its case: a different-cased opaque id is another user.
    const other = controller.drain({ ...SCOPE, userId: SCOPE.userId.toUpperCase() }, { isOffline: true });
    expect(other).not.toBe(first);
    await Promise.all([first, other]);
  });

  it('still clears the scope on sign-out when its metadata cannot be read', async () => {
    const { store, cleared } = fakeStore({
      load: async () => {
        throw new Error('corrupt meta');
      },
    });
    const controller = controllerWith(store);
    await expect(controller.clearScope(SCOPE)).resolves.toBeUndefined();
    expect(cleared).toEqual([`scope:${SCOPE.orgId}`]);
  });

  it('still clears every scope when listScopes or load throws', async () => {
    const listFails = fakeStore({
      listScopes: async () => {
        throw new Error('manifest unreadable');
      },
    });
    await expect(controllerWith(listFails.store).clearAll()).resolves.toBeUndefined();
    expect(listFails.cleared).toEqual(['all']);

    const loadFails = fakeStore({
      load: async () => {
        throw new Error('corrupt meta');
      },
    });
    await expect(controllerWith(loadFails.store).clearAll()).resolves.toBeUndefined();
    expect(loadFails.cleared).toEqual(['all']);
  });
});
