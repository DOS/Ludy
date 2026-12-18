// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  InstagramPublisher,
  LinkedInPublisher,
  MetaPagePublisher,
  TikTokPublisher,
  XPublisher,
  YouTubePublisher,
  collectBoundedStream,
  fixedMediaChunks,
  mediaChunksToReadableStream,
  rangedMediaChunks,
  type PublishInput,
} from '../src/index.ts';

function streamFrom(totalBytes: number, pieceSize = 1024 * 1024): { size: number; chunks: AsyncIterable<Uint8Array> } {
  async function* gen(): AsyncGenerator<Uint8Array> {
    let left = totalBytes;
    let fill = 1;
    while (left > 0) {
      const len = Math.min(pieceSize, left);
      yield new Uint8Array(len).fill(fill);
      left -= len;
      fill = (fill % 250) + 1;
    }
  }
  return { size: totalBytes, chunks: gen() };
}

describe('media-stream helpers (#414)', () => {
  it('re-chunks arbitrary streams with fixedMediaChunks and rangedMediaChunks', async () => {
    const parts: number[] = [];
    for await (const chunk of fixedMediaChunks(streamFrom(25, 7).chunks, 10)) {
      parts.push(chunk.byteLength);
    }
    expect(parts).toEqual([10, 10, 5]);

    const ranged: number[] = [];
    for await (const chunk of rangedMediaChunks(streamFrom(30, 8).chunks, [12, 10, 8])) {
      ranged.push(chunk.byteLength);
    }
    expect(ranged).toEqual([12, 10, 8]);

    const collected = await collectBoundedStream(streamFrom(16, 5).chunks, 16, 32);
    expect(collected.byteLength).toBe(16);

    const web = mediaChunksToReadableStream(streamFrom(14, 6).chunks);
    const reader = web.getReader();
    let total = 0;
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value.byteLength;
    }
    expect(total).toBe(14);
  });
});

describe('streaming social publishers via openMedia (#414)', () => {
  const noReadMedia = async (): Promise<Uint8Array> => {
    throw new Error('readMedia must not be called when openMedia is available');
  };

  it('YouTube streams videos > 8 MiB in 8 MiB resumable chunks without calling readMedia', async () => {
    const ranges: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const u = String(url);
      if (init?.method === 'POST' && u.includes('uploadType=resumable')) {
        return new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=sess-1' } });
      }
      if (init?.method === 'PUT') {
        const range = new Headers(init.headers).get('content-range') ?? '';
        ranges.push(range);
        if (ranges.length === 1) return new Response(null, { status: 308 });
        return new Response(JSON.stringify({ id: 'dQw4w9WgXcQ' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected ${init?.method} ${u}`);
    };
    const size = 9 * 1024 * 1024;
    const publisher = new YouTubePublisher({ clientId: 'cid', clientSecret: 'sec', redirectUri: 'https://app.test/cb' }, fetchImpl);
    const input: PublishInput = {
      externalAccountId: 'UC1234567890123456789012',
      secret: JSON.stringify({ accessToken: 'yt-token' }),
      content: { title: 'Video lớn', body: 'Mô tả', linkUrl: null, media: [{ fileId: 'f-1', mime: 'video/mp4', sizeBytes: size, altText: null }] },
      readMedia: noReadMedia,
      openMedia: async () => streamFrom(size, 1024 * 1024),
      mediaUrl: async () => null,
      settings: { privacy: 'public' },
      callKey: 'ck-1',
      contentHash: 'sha256:abc',
    };
    const result = await publisher.publish(input);
    expect(result).toEqual({ kind: 'accepted', externalId: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
    const chunk = 8 * 1024 * 1024;
    expect(ranges).toEqual([`bytes 0-${chunk - 1}/${size}`, `bytes ${chunk}-${size - 1}/${size}`]);
  });

  it('TikTok streams videos > 16 MiB in 16 MiB chunks without calling readMedia', async () => {
    const ranges: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/inbox/video/init/')) {
        return new Response(JSON.stringify({ data: { publish_id: 'v_inbox_123456', upload_url: 'https://open-upload.tiktokapis.com/video/?id=1' }, error: { code: 'ok' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (init?.method === 'PUT') {
        ranges.push(new Headers(init.headers).get('content-range') ?? '');
        return new Response(null, { status: ranges.length === 1 ? 206 : 201 });
      }
      throw new Error(`unexpected ${init?.method} ${u}`);
    };
    const size = 34 * 1024 * 1024;
    const publisher = new TikTokPublisher({ clientKey: 'ck', clientSecret: 'cs', redirectUri: 'https://app.test/cb', inbox: true }, fetchImpl);
    const result = await publisher.publish({
      externalAccountId: 'open-1',
      secret: JSON.stringify({ accessToken: 'act.1' }),
      content: { title: null, body: 'TikTok clip', linkUrl: null, media: [{ fileId: 'f-1', mime: 'video/mp4', sizeBytes: size, altText: null }] },
      readMedia: noReadMedia,
      openMedia: async () => streamFrom(size, 2 * 1024 * 1024),
      mediaUrl: async () => null,
      settings: { tiktokMode: 'inbox' },
      callKey: 'ck-2',
      contentHash: 'sha256:def',
    });
    expect(result).toEqual({ kind: 'pending', externalRef: 'v_inbox_123456', checkAfterSeconds: 30 });
    const chunk = 16 * 1024 * 1024;
    expect(ranges).toEqual([`bytes 0-${chunk - 1}/${size}`, `bytes ${chunk}-${size - 1}/${size}`]);
  });

  it('LinkedIn and X stream parts via openMedia without calling readMedia', async () => {
    const liUploadedSizes: number[] = [];
    const liFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('initializeUpload')) {
        return new Response(
          JSON.stringify({
            value: {
              video: 'urn:li:video:12345',
              uploadToken: 'tok',
              uploadInstructions: [
                { uploadUrl: 'https://upload.linkedin.test/p1', firstByte: 0, lastByte: 3_999_999 },
                { uploadUrl: 'https://upload.linkedin.test/p2', firstByte: 4_000_000, lastByte: 4_999_999 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.startsWith('https://upload.linkedin.test/')) {
        const len = init?.body instanceof Blob ? init.body.size : init?.body instanceof Uint8Array ? init.body.byteLength : 0;
        liUploadedSizes.push(len);
        return new Response(null, { status: 200, headers: { etag: `"etag-${liUploadedSizes.length}"` } });
      }
      if (u.includes('finalizeUpload')) return new Response(JSON.stringify({}), { status: 200 });
      if (u.includes('/rest/videos/')) return new Response(JSON.stringify({ status: 'AVAILABLE' }), { status: 200 });
      if (u.includes('/rest/posts')) return new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:999' } });
      throw new Error(`unexpected ${u}`);
    };
    const li = new LinkedInPublisher({ clientId: 'c', clientSecret: 's', redirectUri: 'https://app.test/cb' }, liFetch);
    const liOut = await li.publish({
      externalAccountId: 'urn:li:person:abc',
      secret: JSON.stringify({ accessToken: 'li-tok' }),
      content: { title: null, body: 'Hello LI', linkUrl: null, media: [{ fileId: 'f-1', mime: 'video/mp4', sizeBytes: 5_000_000, altText: null }] },
      readMedia: noReadMedia,
      openMedia: async () => streamFrom(5_000_000, 1_000_000),
      mediaUrl: async () => null,
      settings: {},
      callKey: 'ck-li',
      contentHash: 'sha256:li',
    });
    expect(liOut.kind).toBe('accepted');
    expect(liUploadedSizes).toEqual([4_000_000, 1_000_000]);

    const xAppends: number[] = [];
    const xFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/media/upload/initialize')) return new Response(JSON.stringify({ data: { id: '777' } }), { status: 200 });
      if (u.includes('/append')) {
        const form = init?.body;
        xAppends.push(form instanceof FormData ? Number(form.get('segment_index')) : -1);
        return new Response(JSON.stringify({}), { status: 204 });
      }
      if (u.includes('/finalize')) return new Response(JSON.stringify({ data: { processing_info: { state: 'succeeded' } } }), { status: 200 });
      if (u.includes('/2/tweets')) return new Response(JSON.stringify({ data: { id: '888' } }), { status: 201 });
      throw new Error(`unexpected ${u}`);
    };
    const x = new XPublisher({ clientId: 'c', clientSecret: 's', redirectUri: 'https://app.test/cb' }, xFetch);
    const xOut = await x.publish({
      externalAccountId: '12345',
      secret: JSON.stringify({ accessToken: 'x-tok' }),
      content: { title: null, body: 'Hello X', linkUrl: null, media: [{ fileId: 'f-1', mime: 'video/mp4', sizeBytes: 5 * 1024 * 1024, altText: null }] },
      readMedia: noReadMedia,
      openMedia: async () => streamFrom(5 * 1024 * 1024, 1024 * 1024),
      mediaUrl: async () => null,
      settings: {},
      callKey: 'ck-x',
      contentHash: 'sha256:x',
    });
    expect(xOut.kind).toBe('accepted');
    expect(xAppends).toEqual([0, 1]);
  });

  it('Meta Page feed video (>25 MB) uses resumable chunks and Instagram Reel streams via ReadableStream without readMedia', async () => {
    const fbSize = 26 * 1024 * 1024;
    const fbPhases: string[] = [];
    const fbFetch: typeof fetch = async (_url, init) => {
      const body = init?.body;
      let phase = '';
      if (body instanceof FormData) phase = String(body.get('upload_phase') ?? '');
      else if (typeof body === 'string') phase = new URLSearchParams(body).get('upload_phase') ?? '';
      fbPhases.push(phase);
      if (phase === 'start') {
        return new Response(JSON.stringify({ upload_session_id: 's1', video_id: '9001', start_offset: '0', end_offset: String(16 * 1024 * 1024) }), { status: 200 });
      }
      if (phase === 'transfer') {
        const start = Number((body as FormData).get('start_offset'));
        if (start === 0) return new Response(JSON.stringify({ start_offset: String(16 * 1024 * 1024), end_offset: String(fbSize) }), { status: 200 });
        return new Response(JSON.stringify({ start_offset: String(fbSize), end_offset: String(fbSize) }), { status: 200 });
      }
      if (phase === 'finish') return new Response(JSON.stringify({ success: true }), { status: 200 });
      throw new Error(`unexpected phase ${phase}`);
    };
    const fb = new MetaPagePublisher({ appId: 'a', appSecret: 's', redirectUri: 'https://app.test/cb' }, fbFetch);
    const fbRes = await fb.publish({
      externalAccountId: '123456',
      secret: JSON.stringify({ accessToken: 'fb-tok' }),
      content: { title: 'Big FB video', body: 'Caption', linkUrl: null, media: [{ fileId: 'f-1', mime: 'video/mp4', sizeBytes: fbSize, altText: null }] },
      readMedia: noReadMedia,
      openMedia: async () => streamFrom(fbSize, 2 * 1024 * 1024),
      mediaUrl: async () => null,
      settings: {},
      callKey: 'ck-fb',
      contentHash: 'sha256:fb',
    });
    expect(fbRes).toEqual({ kind: 'accepted', externalId: '123456_9001', url: 'https://www.facebook.com/123456/videos/9001' });
    expect(fbPhases).toEqual(['start', 'transfer', 'transfer', 'finish']);

    let igStreamSeen = false;
    const igFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('content_publishing_limit')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (u.includes('/media_publish')) return new Response(JSON.stringify({ id: '5555' }), { status: 200 });
      if (u.includes('rupload.facebook.com/ig-api-upload')) {
        igStreamSeen = init?.body instanceof ReadableStream;
        // Consume stream cleanly.
        if (init?.body instanceof ReadableStream) {
          const reader = init.body.getReader();
          while (!(await reader.read()).done) {
            // drain
          }
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (u.includes('/media')) return new Response(JSON.stringify({ id: '4444' }), { status: 200 });
      if (u.includes('4444')) return new Response(JSON.stringify({ status_code: 'FINISHED' }), { status: 200 });
      return new Response(JSON.stringify({ permalink: 'https://instagram.com/reel/5555' }), { status: 200 });
    };
    const ig = new InstagramPublisher({ appId: 'a', appSecret: 's', redirectUri: 'https://app.test/cb' }, igFetch, { pollMs: 1, waitMs: 5_000 });
    const igRes = await ig.publish({
      externalAccountId: '99999',
      secret: JSON.stringify({ accessToken: 'ig-tok' }),
      content: { title: null, body: 'Reel!', linkUrl: null, media: [{ fileId: 'f-1', mime: 'video/mp4', sizeBytes: 1024, altText: null }] },
      readMedia: noReadMedia,
      openMedia: async () => streamFrom(1024, 256),
      mediaUrl: async () => null,
      settings: {},
      callKey: 'ck-ig',
      contentHash: 'sha256:ig',
    });
    expect(igRes.kind).toBe('accepted');
    expect(igStreamSeen).toBe(true);
  });
});
