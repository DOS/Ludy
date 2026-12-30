// SPDX-License-Identifier: AGPL-3.0-only
// Fake-XHR transport tests for uploadMeetingMedia / stageMediaUpload (#13870):
// real byte-based progress in direct and presigned modes, abort during XHR,
// abort during UPLOAD_BUSY retry backoff, and XHR onerror mapping to Failed to fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isMeetingUploadAborted, type MeetingUploadProgress } from '../src/lib/meeting-upload.ts';
import { isNetworkFailure } from '../src/lib/network-error.ts';

const authState = vi.hoisted(() => ({
  uploads: 'direct' as 'direct' | 'presigned',
  token: 'test-token',
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ uploads: authState.uploads }),
  accessToken: async () => authState.token,
  afterMfaRefusal: vi.fn(),
  auth: () => ({ signOut: vi.fn() }),
  secondFactorStillOwed: () => false,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
  serverOrigin: () => 'https://api.ludy.test',
}));

const { uploadMeetingMedia } = await import('../src/lib/api.ts');

class FakeXHR {
  static instances: FakeXHR[] = [];
  method = '';
  url = '';
  withCredentials = false;
  headers: Record<string, string> = {};
  status = 200;
  responseText = '';
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  aborted = false;
  body: unknown = null;

  constructor() {
    FakeXHR.instances.push(this);
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k.toLowerCase()] = v;
  }
  getResponseHeader(name: string) {
    return name.toLowerCase() === 'content-type' ? 'application/json' : null;
  }
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
}

describe('uploadMeetingMedia XHR transport (#13870)', () => {
  beforeEach(() => {
    FakeXHR.instances = [];
    authState.uploads = 'direct';
    vi.stubGlobal('XMLHttpRequest', FakeXHR);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports real byte progress in direct mode and pins org header', async () => {
    const events: MeetingUploadProgress[] = [];
    const file = new File([new Uint8Array(1000)], 'meeting.m4a', { type: 'audio/mp4' });
    const promise = uploadMeetingMedia('m-1', 'audio', file, undefined, undefined, {
      orgSlug: 'org-a',
      onProgress: (p) => events.push(p),
    });

    await vi.waitFor(() => expect(FakeXHR.instances).toHaveLength(1));
    const xhr = FakeXHR.instances[0]!;
    expect(xhr.url).toBe('https://api.ludy.test/api/meetings/m-1/media?kind=audio');
    expect(xhr.headers['x-ludy-org']).toBe('org-a');
    expect(xhr.headers['authorization']).toBe('Bearer test-token');

    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 400, total: 1000 });
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 995, total: 1000 });
    xhr.status = 200;
    xhr.responseText = JSON.stringify({ fileId: 'f-1' });
    xhr.onload?.();

    await expect(promise).resolves.toEqual({ fileId: 'f-1' });
    expect(events).toEqual([
      { loaded: 0, total: 1000, percent: 0 },
      { loaded: 400, total: 1000, percent: 40 },
      { loaded: 995, total: 1000, percent: 99 },
      { loaded: 1000, total: 1000, percent: 100 },
    ]);
  });

  it('aborts active XHR immediately and maps XHR onerror to network failure', async () => {
    const controller = new AbortController();
    const file = new File([new Uint8Array(100)], 'a.mp3', { type: 'audio/mpeg' });
    const aborted = uploadMeetingMedia('m-1', 'audio', file, undefined, undefined, {
      orgSlug: 'org-a',
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(FakeXHR.instances).toHaveLength(1));
    controller.abort();
    expect(FakeXHR.instances[0]!.aborted).toBe(true);
    await expect(aborted).rejects.toSatisfy(isMeetingUploadAborted);

    FakeXHR.instances = [];
    const errored = uploadMeetingMedia('m-1', 'audio', file, undefined, undefined, { orgSlug: 'org-a' });
    await vi.waitFor(() => expect(FakeXHR.instances).toHaveLength(1));
    FakeXHR.instances[0]!.onerror?.();
    await expect(errored).rejects.toSatisfy(isNetworkFailure);
  });

  it('marks retrying during UPLOAD_BUSY retry sleep even after 100% sent and aborts immediately', async () => {
    const controller = new AbortController();
    const events: MeetingUploadProgress[] = [];
    const file = new File([new Uint8Array(100)], 'a.mp3', { type: 'audio/mpeg' });
    const promise = uploadMeetingMedia('m-1', 'audio', file, undefined, undefined, {
      orgSlug: 'org-a',
      signal: controller.signal,
      onProgress: (p) => events.push(p),
    });
    await vi.waitFor(() => expect(FakeXHR.instances).toHaveLength(1));
    const xhr = FakeXHR.instances[0]!;
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 100, total: 100 });
    xhr.status = 503;
    xhr.responseText = JSON.stringify({ code: 'UPLOAD_BUSY', message: 'busy' });
    xhr.onload?.();

    await vi.waitFor(() => expect(events.some((e) => e.retrying === true)).toBe(true));
    controller.abort();
    await expect(promise).rejects.toSatisfy(isMeetingUploadAborted);
    expect(FakeXHR.instances).toHaveLength(1);
  });

  it('omits credentials and org headers on presigned bucket XHR upload and emits progress', async () => {
    authState.uploads = 'presigned';
    const events: MeetingUploadProgress[] = [];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ uploadId: 'up-1', url: 'https://s3.example.test/bucket', fields: { key: 'k1' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ fileId: 'f-2' }), { status: 200, headers: { 'content-type': 'application/json' } }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const file = new File([new Uint8Array(500)], 'call.mp3', { type: 'audio/mpeg' });
    const promise = uploadMeetingMedia('m-2', 'audio', file, undefined, undefined, {
      orgSlug: 'org-b',
      onProgress: (p) => events.push(p),
    });

    await vi.waitFor(() => expect(FakeXHR.instances).toHaveLength(1));
    const xhr = FakeXHR.instances[0]!;
    expect(xhr.url).toBe('https://s3.example.test/bucket');
    expect(xhr.withCredentials).toBe(false);
    expect(xhr.headers['authorization']).toBeUndefined();
    expect(xhr.headers['x-ludy-org']).toBeUndefined();

    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 250, total: 500 });
    xhr.status = 204;
    xhr.responseText = '';
    xhr.onload?.();

    await expect(promise).resolves.toEqual({ fileId: 'f-2' });
    expect(events.some((e) => e.percent === 50)).toBe(true);
    expect(events.at(-1)?.percent).toBe(100);
  });

  it('rejects a 200 non-JSON or missing-fileId response in direct mode so recordings are never deleted prematurely', async () => {
    const file = new File([new Uint8Array(100)], 'a.mp3', { type: 'audio/mpeg' });
    const htmlPromise = uploadMeetingMedia('m-3', 'audio', file, undefined, undefined, { orgSlug: 'org-a' });
    await vi.waitFor(() => expect(FakeXHR.instances).toHaveLength(1));
    FakeXHR.instances[0]!.status = 200;
    FakeXHR.instances[0]!.responseText = '<html>captive portal</html>';
    FakeXHR.instances[0]!.onload?.();
    await expect(htmlPromise).rejects.toThrow();

    FakeXHR.instances = [];
    const emptyPromise = uploadMeetingMedia('m-3', 'audio', file, undefined, undefined, { orgSlug: 'org-a' });
    await vi.waitFor(() => expect(FakeXHR.instances).toHaveLength(1));
    FakeXHR.instances[0]!.status = 200;
    FakeXHR.instances[0]!.responseText = '{}';
    FakeXHR.instances[0]!.onload?.();
    await expect(emptyPromise).rejects.toThrow();
  });
});
