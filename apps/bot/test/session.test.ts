// SPDX-License-Identifier: AGPL-3.0-only
// crove-bot's stream reader against a scripted Zoom RTMS server (L4b-4, #6082): the signaling and media handshakes, the audio cut into WAV pieces, keep-alives, a dropped stream and its reconnect, a refused grant, a
// sink that fails or hangs, and every bound (message size, buffered audio, silence, grant length). No network, no Zoom account; the wire is the one Zoom's pages describe.
import { describe, expect, it } from 'vitest';
import { PIECE_BYTES, runSession, type SessionDeps, type SessionResult } from '../src/session.ts';
import { FakeRtms, FakeSink, ManualClock, MEDIA_URL, MEETING_UUID, SECRETS, SIGNALING_URL, SIGNATURE, STREAM_ID, audioMessage, grantOf, second, settle } from './fake-rtms.ts';
import type { BotGrant } from '../src/grant.ts';

async function start(grantOver: Partial<BotGrant> = {}, deps: Partial<SessionDeps> = {}) {
  const clock = new ManualClock();
  const server = new FakeRtms();
  const sink = new FakeSink();
  const logs: string[] = [];
  const abort = new AbortController();
  const promise: Promise<SessionResult> = runSession(grantOf(clock.now(), grantOver), {
    connect: server.connect,
    sink,
    allowedHosts: ['.zoom.us'],
    clock,
    signal: abort.signal,
    log: (event, value) => logs.push(value === undefined ? event : `${event} ${value}`),
    ...deps,
  });
  await settle();
  return { clock, server, sink, logs, abort, promise };
}
const feed = async (server: FakeRtms, from: number, seconds: number) => {
  for (let i = from; i < from + seconds; i += 1) server.last('media').deliver(audioMessage(second(i)));
  await settle();
};
const endStream = (server: FakeRtms) => server.last('signaling').deliver({ msg_type: 9, state: 5, stop_reason: 0 });

describe('the handshakes', () => {
  it('connects to the grant, signs both handshakes as Zoom documents, asks for mixed mono 16 kHz L16 audio with no pre-buffered audio and no payload encryption, and acknowledges the stream', async () => {
    const { server, promise } = await start();
    expect(server.addresses).toEqual([SIGNALING_URL, MEDIA_URL]);
    expect(server.last('signaling').sent).toEqual([
      { msg_type: 1, protocol_version: 2, sequence: 1, meeting_uuid: MEETING_UUID, rtms_stream_id: STREAM_ID, signature: SIGNATURE, buffer_data: false },
      { msg_type: 7, rtms_stream_id: STREAM_ID },
    ]);
    expect(server.last('media').sent).toEqual([
      {
        msg_type: 3,
        protocol_version: 2,
        sequence: 1,
        meeting_uuid: MEETING_UUID,
        rtms_stream_id: STREAM_ID,
        signature: SIGNATURE,
        media_type: 1,
        media_params: { audio: { content_type: 2, sample_rate: 1, channel: 1, codec: 1, data_opt: 1, send_rate: 1000 } },
      },
    ]);
    endStream(server);
    expect((await promise).reason).toBe('STREAM_ENDED');
  });

  it('answers a keep-alive on each connection with its own timestamp', async () => {
    const { server, promise } = await start();
    server.last('signaling').deliver({ msg_type: 12, timestamp: 111 });
    server.last('media').deliver({ msg_type: 12, timestamp: 222 });
    expect(server.last('signaling').sent.at(-1)).toEqual({ msg_type: 13, timestamp: 111 });
    expect(server.last('media').sent.at(-1)).toEqual({ msg_type: 13, timestamp: 222 });
    endStream(server);
    await promise;
  });

  it('refuses a stream address of the grant that is not on the allowlist, and a media address Zoom answers with that is not, before any socket is opened for it', async () => {
    const badGrant = await start({ stream: { serverUrl: 'wss://evil.example.invalid/x', meetingUuid: MEETING_UUID, streamId: STREAM_ID, signature: SIGNATURE } });
    expect((await badGrant.promise).reason).toBe('BAD_SERVER_URL');
    expect(badGrant.server.sockets).toHaveLength(0);
    const server = new FakeRtms();
    server.script = { mediaAddress: 'wss://evil.example.invalid:443/media' };
    const started = await start({}, { connect: server.connect });
    expect((await started.promise).reason).toBe('BAD_SERVER_URL');
    expect(server.media()).toHaveLength(0);
    expect(server.signaling()).toHaveLength(1);
  });

  it('holds every stream address to the egress pre-check before its socket is opened, and ends as a bad address when it fails (#7100)', async () => {
    const asked: string[] = [];
    const blockedSignaling = await start({}, { checkAddress: async (address) => (asked.push(address), false) });
    expect((await blockedSignaling.promise).reason).toBe('BAD_SERVER_URL');
    expect(blockedSignaling.server.sockets).toHaveLength(0);
    expect(asked).toEqual([SIGNALING_URL]);
    // The signaling address passes, the media address Zoom answers with does not: no media socket, no reconnect loop.
    const mediaAsked: string[] = [];
    const blockedMedia = await start({}, { checkAddress: async (address) => (mediaAsked.push(address), address === SIGNALING_URL) });
    expect((await blockedMedia.promise).reason).toBe('BAD_SERVER_URL');
    expect(blockedMedia.server.media()).toHaveLength(0);
    expect(blockedMedia.server.signaling()).toHaveLength(1);
    expect(mediaAsked).toEqual([SIGNALING_URL, MEDIA_URL]);
    const open = await start({}, { checkAddress: async () => true });
    expect(open.server.addresses).toEqual([SIGNALING_URL, MEDIA_URL]);
    endStream(open.server);
    expect((await open.promise).reason).toBe('STREAM_ENDED');
  });

  it('ends as a bad address, with no reconnect, when a socket says its own connect was refused by the egress guard, and reconnects on any other close (#7117)', async () => {
    const refused = await start();
    refused.server.last('signaling').egressRefused = true;
    refused.server.last('signaling').drop();
    expect((await refused.promise).reason).toBe('BAD_SERVER_URL');
    await refused.clock.advance(100_000);
    expect(refused.server.signaling()).toHaveLength(1);
    const plain = await start();
    plain.server.last('signaling').drop();
    await plain.clock.advance(3_000);
    expect(plain.server.signaling()).toHaveLength(2);
    plain.abort.abort();
    await plain.promise;
  });

  it('treats a pre-check that fails (a lookup error) as a failed connection and tries again, and ignores a late answer of a dropped attempt (#7100)', async () => {
    let calls = 0;
    const late: Array<(isPublic: boolean) => void> = [];
    const { server, clock, promise } = await start(
      {},
      {
        checkAddress: (address) => {
          calls += 1;
          if (calls === 1) return Promise.reject(new Error('ENOTFOUND'));
          if (calls === 2) return new Promise<boolean>((resolve) => late.push(resolve));
          return Promise.resolve(address.length > 0);
        },
      },
    );
    expect(calls).toBe(1);
    expect(server.sockets).toHaveLength(0);
    // The first lookup failed: the stream is lost and comes back after the first backoff; the second lookup hangs until the handshake timer drops the attempt.
    await clock.advance(3_000);
    expect(calls).toBe(2);
    await clock.advance(10_000);
    // The second backoff is 6 s.
    await clock.advance(6_000);
    // The signaling address (call 3) passed and Zoom's media address (call 4) is checked the same way.
    expect(calls).toBe(4);
    expect(server.signaling()).toHaveLength(1);
    // The hung attempt answers after it was dropped: it opens nothing.
    late[0]?.(true);
    await settle();
    expect(server.signaling()).toHaveLength(1);
    endStream(server);
    expect((await promise).reason).toBe('STREAM_ENDED');
  });

  it('ends on a handshake Zoom refuses for good (a bad signature), and tries again after one it may accept later', async () => {
    const refused = new FakeRtms();
    refused.script = { signalingStatus: 3 };
    const a = await start({}, { connect: refused.connect });
    expect((await a.promise).reason).toBe('HANDSHAKE_REFUSED');
    expect(refused.signaling()).toHaveLength(1);
    const again = new FakeRtms();
    again.script = { signalingStatus: 45 };
    const b = await start({}, { connect: again.connect });
    expect(again.signaling()).toHaveLength(1);
    await b.clock.advance(3000);
    expect(again.signaling()).toHaveLength(2);
    b.abort.abort();
    expect((await b.promise).reason).toBe('ABORTED');
  });
});

describe('the audio', () => {
  it('cuts the stream into 15 second WAV pieces in order, sends the last short one when the stream ends, and logs only fixed words and numbers', async () => {
    const { server, sink, logs, promise } = await start();
    await feed(server, 0, 31);
    endStream(server);
    const result = await promise;
    expect(result).toMatchObject({ reason: 'STREAM_ENDED', piecesStored: 3, framesDropped: 0, bytesReceived: 31 * 32_000 });
    expect(sink.pieces.map((p) => [p.seq, p.lengthSeconds])).toEqual([
      [0, 15],
      [1, 15],
      [2, 1],
    ]);
    const first = sink.pieces[0]?.bytes as Uint8Array;
    expect(Buffer.from(first.subarray(0, 4)).toString()).toBe('RIFF');
    expect(Buffer.from(first.subarray(8, 12)).toString()).toBe('WAVE');
    expect(first.byteLength).toBe(44 + PIECE_BYTES);
    // The seconds are in order inside a piece, and the second piece starts where the first ended.
    expect(first[44]).toBe(0);
    expect(first[44 + 32_000]).toBe(1);
    expect(sink.pieces[1]?.bytes[44]).toBe(15);
    // Nothing of the grant, an address, an id or a signature is in what was logged.
    for (const secret of SECRETS) expect(logs.join('\n')).not.toContain(secret);
    expect(logs.every((line) => /^[a-z_]+( \d+)?$/.test(line))).toBe(true);
  });

  it('drops a frame that disagrees with its own length, is not whole samples, or has no data, and ignores text that is not JSON', async () => {
    const { server, sink, promise } = await start();
    const media = server.last('media');
    media.deliver(audioMessage(second(1), { length: 5 }));
    media.deliver(audioMessage(new Uint8Array(3)));
    media.deliver(audioMessage(second(2), { data: 5 }));
    // Text that is not base64: Node's decoder would skip what it cannot read, so the frame is dropped instead of taken as audio.
    media.deliver(audioMessage(second(3), { data: '!!!!AAAA', length: 3 }));
    media.deliver('not json');
    // Fewer than a second of audio is no piece.
    media.deliver(audioMessage(new Uint8Array(1000)));
    await settle();
    endStream(server);
    const result = await promise;
    expect(result.framesDropped).toBe(4);
    expect(result.bytesReceived).toBe(1000);
    expect(sink.pieces).toHaveLength(0);
  });

  it('ends when a message is larger than Zoom could send', async () => {
    const { server, promise } = await start();
    server.last('media').deliver(`{"x":"${'a'.repeat(300_000)}"}`);
    expect((await promise).reason).toBe('MESSAGE_TOO_LARGE');
  });

  it('ends when the stream is terminated, by the stream state as well as by the session state', async () => {
    const { server, promise } = await start();
    server.last('signaling').deliver({ msg_type: 8, state: 4, reason: 0 });
    expect((await promise).reason).toBe('STREAM_ENDED');
  });
});

describe('a dropped stream', () => {
  it('reconnects after the first backoff, keeps the audio so far, and goes on filling the same piece', async () => {
    const { server, sink, clock, promise } = await start();
    await feed(server, 0, 10);
    server.last('media').drop();
    await clock.advance(2999);
    expect(server.signaling()).toHaveLength(1);
    await clock.advance(1);
    expect(server.signaling()).toHaveLength(2);
    expect(server.media()).toHaveLength(2);
    await feed(server, 10, 5);
    endStream(server);
    expect((await promise).reason).toBe('STREAM_ENDED');
    expect(sink.pieces.map((p) => p.lengthSeconds)).toEqual([15]);
    expect(sink.pieces[0]?.bytes[44 + 9 * 32_000]).toBe(9);
    expect(sink.pieces[0]?.bytes[44 + 10 * 32_000]).toBe(10);
  });

  it('gives up after a number of reconnects in one run, even when each one worked, so a flapping stream cannot go on for ever (#7100)', async () => {
    const { server, clock, promise } = await start();
    for (let i = 0; i < 20; i += 1) {
      server.last('media').drop();
      // A reconnect that worked resets the backoff, so each wait is the first one.
      await clock.advance(3_000);
      expect(server.signaling()).toHaveLength(i + 2);
      await feed(server, i, 1);
    }
    server.last('media').drop();
    const result = await promise;
    expect(result.reason).toBe('STREAM_LOST');
    expect(server.signaling()).toHaveLength(21);
  });

  it('gives up after about a minute of failed reconnects and still sends the audio it has', async () => {
    const { server, sink, clock, promise } = await start();
    await feed(server, 0, 20);
    server.script = { silent: true };
    server.last('media').drop();
    await clock.advance(100_000);
    const result = await promise;
    expect(result.reason).toBe('STREAM_LOST');
    // The first 15 seconds were a piece already; the 5 left are cut and sent at the end.
    expect(sink.pieces.map((p) => p.lengthSeconds)).toEqual([15, 5]);
  });

  it('counts 65 seconds without a message on a started stream as a lost one', async () => {
    const { server, clock, abort, promise } = await start();
    await clock.advance(65_000);
    await clock.advance(3000);
    expect(server.signaling()).toHaveLength(2);
    abort.abort();
    await promise;
  });
});

describe('the sink and the grant', () => {
  it('stops at once, with both sockets closed and nothing more sent, when the sink refuses the grant', async () => {
    const { server, sink, promise } = await start();
    sink.default = 'refused';
    await feed(server, 0, 15);
    const result = await promise;
    expect(result.reason).toBe('GRANT_REFUSED');
    expect(sink.calls).toBe(1);
    expect(server.sockets.every((socket) => socket.closed)).toBe(true);
    server.last('media').deliver(audioMessage(second(1)));
    await settle();
    expect(sink.calls).toBe(1);
  });

  it('ends with its own reason when the kernel calls a piece malformed (a 400), apart from a refused grant (#7100)', async () => {
    const { server, sink, promise } = await start();
    sink.default = 'rejected';
    await feed(server, 0, 15);
    const result = await promise;
    expect(result.reason).toBe('CHUNK_REJECTED');
    expect(sink.calls).toBe(1);
    expect(server.sockets.every((socket) => socket.closed)).toBe(true);
    server.last('media').deliver(audioMessage(second(1)));
    await settle();
    expect(sink.calls).toBe(1);
  });

  it('waits as long as the kernel asked (retry-after) before the next attempt, once, then goes back to the backoff (#7100)', async () => {
    const { server, sink, clock, promise } = await start();
    sink.answers.push({ answer: 'retry', afterMs: 5_000 }, 'retry', 'stored');
    await feed(server, 0, 15);
    expect(sink.calls).toBe(1);
    await clock.advance(4_999);
    expect(sink.calls).toBe(1);
    await clock.advance(1);
    expect(sink.calls).toBe(2);
    // The ask was spent: the next wait is the plain backoff of the second retry (2 s).
    await clock.advance(1_999);
    expect(sink.calls).toBe(2);
    await clock.advance(1);
    expect(sink.calls).toBe(3);
    endStream(server);
    expect(await promise).toMatchObject({ reason: 'STREAM_ENDED', piecesStored: 1 });
  });

  it('ends at the kernel\'s piece limit instead of cutting a piece it would refuse (#7100)', async () => {
    const { server, sink, promise } = await start({ expiresAtMs: 1_800_000_000_000 + 10 * 3_600_000, maxSeconds: 10 * 3_600 });
    sink.keepPieces = false;
    // 1000 pieces of 15 seconds; the run ends on the last one, whatever Zoom still sends.
    for (let i = 0; i < 1_000 * 15; i += 1) {
      server.last('media').deliver(audioMessage(second(i)));
      // Let the pump send each piece as it is cut, so the buffer limit (two minutes of audio) is never reached.
      if (i % 15 === 14) await settle();
    }
    await settle();
    const result = await promise;
    expect(result.reason).toBe('MAX_DURATION');
    expect(sink.calls).toBe(1_000);
    expect(sink.stored).toBe(1_000);
  }, 60_000);

  it('tries a piece again with a backoff when the sink fails, and ends when it keeps failing', async () => {
    const ok = await start();
    ok.sink.answers.push('retry', 'retry');
    await feed(ok.server, 0, 15);
    await ok.clock.advance(1000);
    await ok.clock.advance(2000);
    endStream(ok.server);
    const done = await ok.promise;
    expect(ok.sink.calls).toBe(3);
    expect(done).toMatchObject({ reason: 'STREAM_ENDED', piecesStored: 1 });
    const failing = await start();
    failing.sink.default = 'retry';
    await feed(failing.server, 0, 15);
    await failing.clock.advance(1000 + 2000 + 4000 + 8000);
    expect((await failing.promise).reason).toBe('SINK_FAILED');
    expect(failing.sink.calls).toBe(5);
  });

  it('retries the last pieces at the end of the stream as it did while streaming, and reports a refusal there as the result, not as a quiet end', async () => {
    const ok = await start();
    ok.sink.answers.push('stored', 'retry', 'retry');
    await feed(ok.server, 0, 20);
    endStream(ok.server);
    await settle();
    await ok.clock.advance(1000);
    await ok.clock.advance(2000);
    const done = await ok.promise;
    expect(done).toMatchObject({ reason: 'STREAM_ENDED', piecesStored: 2 });
    expect(ok.sink.pieces.map((p) => p.seq)).toEqual([0, 1]);
    const refused = await start();
    refused.sink.answers.push('stored', 'refused');
    await feed(refused.server, 0, 20);
    endStream(refused.server);
    const result = await refused.promise;
    expect(result).toMatchObject({ reason: 'GRANT_REFUSED', piecesStored: 1 });
    expect(refused.sink.calls).toBe(2);
  });

  it('reports a refusal that arrives after the stream already ended, and sends nothing more', async () => {
    const { server, sink, promise } = await start();
    sink.defer = true;
    await feed(server, 0, 20);
    endStream(server);
    await settle();
    sink.release('refused');
    const result = await promise;
    expect(result.reason).toBe('GRANT_REFUSED');
    expect(sink.calls).toBe(1);
  });

  it('treats a sink that throws at once, and a connect that throws, as failures, and never lets an error through', async () => {
    const { server, sink, clock, promise } = await start();
    sink.throwSync = true;
    await feed(server, 0, 15);
    await clock.advance(1000 + 2000 + 4000 + 8000);
    expect((await promise).reason).toBe('SINK_FAILED');
    expect(sink.calls).toBe(5);
    const throwing = await start({}, { connect: () => { throw new Error('no network'); } });
    await throwing.clock.advance(100_000);
    expect((await throwing.promise).reason).toBe('STREAM_LOST');
  });

  it('does not wait for a sink that never answers: each piece times out, and the session ends', async () => {
    const { server, sink, clock, promise } = await start();
    sink.hang = true;
    await feed(server, 0, 15);
    await clock.advance(120_000);
    expect((await promise).reason).toBe('SINK_FAILED');
  });

  it('ends, without waiting for the sink, when the audio waiting for it passes two minutes', async () => {
    const { server, sink, promise } = await start();
    sink.hang = true;
    await feed(server, 0, 125);
    const result = await promise;
    expect(result.reason).toBe('BACKPRESSURE');
    expect(sink.calls).toBe(1);
  });

  it('ends at the grant expiry without sending what is left, and at its maximum length sending it', async () => {
    const expiring = await start({ expiresAtMs: 1_800_000_000_000 + 30_000 });
    await feed(expiring.server, 0, 5);
    await expiring.clock.advance(30_000);
    expect((await expiring.promise).reason).toBe('GRANT_EXPIRED');
    expect(expiring.sink.pieces).toHaveLength(0);
    const capped = await start({ maxSeconds: 30 });
    await feed(capped.server, 0, 5);
    await capped.clock.advance(30_000);
    expect((await capped.promise).reason).toBe('MAX_DURATION');
    expect(capped.sink.pieces.map((p) => p.lengthSeconds)).toEqual([5]);
  });

  it('refuses a grant that has already expired, and ends on an abort without touching the sink', async () => {
    const clock = new ManualClock();
    const expired = await runSession(grantOf(clock.now(), { expiresAtMs: clock.now() - 1 }), { connect: new FakeRtms().connect, sink: new FakeSink(), allowedHosts: ['.zoom.us'], clock });
    expect(expired.reason).toBe('GRANT_EXPIRED');
    const { server, sink, abort, promise } = await start();
    await feed(server, 0, 3);
    abort.abort();
    expect((await promise).reason).toBe('ABORTED');
    expect(sink.calls).toBe(0);
    expect(server.sockets.every((socket) => socket.closed)).toBe(true);
  });

  it('stops draining queued chunks locally without extra sink attempts or retry waits once the grant expires', async () => {
    const retrying = await start({ expiresAtMs: 1_800_000_000_000 + 2_500 });
    retrying.sink.answers.push('stored');
    retrying.sink.default = 'retry';
    await feed(retrying.server, 0, 20);
    endStream(retrying.server);
    await settle();
    expect(retrying.sink.calls).toBe(2);
    await retrying.clock.advance(1_000);
    expect(retrying.sink.calls).toBe(3);
    // The next retry backoff is 2_000 ms (to +3_000), but the grant expires at +2_500 so the sleep aborts at once without a 4th send.
    await retrying.clock.advance(1_500);
    expect(await retrying.promise).toMatchObject({ reason: 'GRANT_EXPIRED', piecesStored: 1 });
    expect(retrying.sink.calls).toBe(3);
    expect(retrying.clock.pending()).toBe(0);

    const queued = await start({ expiresAtMs: 1_800_000_000_000 + 1_000 });
    queued.sink.defer = true;
    await feed(queued.server, 0, 20);
    endStream(queued.server);
    await queued.clock.advance(1_000);
    queued.sink.release('stored');
    expect(await queued.promise).toMatchObject({ reason: 'GRANT_EXPIRED', piecesStored: 1 });
    expect(queued.sink.calls).toBe(1);
    expect(queued.clock.pending()).toBe(0);
  });
});

// #7098 (ADR-0052: no audio is stored before the notice): audio the kernel refuses for want of the notice is dropped, never sent again, and the session goes on until the kernel keeps a piece.
describe('the notice gate', () => {
  it('drops the piece the kernel refuses for want of the notice, keeps polling with short pieces, and sends nothing recorded before the refusal once the notice is confirmed', async () => {
    const { server, sink, promise } = await start();
    sink.answers.push('notice');
    // Seconds 0 to 14 are cut as the first piece, and the kernel says the notice is not confirmed: that audio is gone.
    await feed(server, 0, 15);
    expect(sink.pieces).toHaveLength(0);
    expect(sink.calls).toBe(1);
    // The recorder confirms. The next piece is a short one (10 seconds), is the first piece again (seq 0, which carries the container header), and holds audio from after the refusal only.
    await feed(server, 15, 10);
    expect(sink.pieces.map((p) => [p.seq, p.lengthSeconds])).toEqual([[0, 10]]);
    expect(sink.pieces[0]?.bytes[44]).toBe(15);
    // Pieces go back to their full length once one is kept.
    await feed(server, 25, 15);
    expect(sink.pieces.map((p) => [p.seq, p.lengthSeconds])).toEqual([
      [0, 10],
      [1, 15],
    ]);
    expect(sink.pieces[1]?.bytes[44]).toBe(25);
    endStream(server);
    expect(await promise).toMatchObject({ reason: 'STREAM_ENDED', piecesStored: 2 });
  });

  it('does not end the stream when the recorder takes longer than the retries of a piece (a slow notice): every refused piece is dropped, no audio is queued, and the session ends only by its own rules', async () => {
    const { server, sink, promise } = await start();
    sink.default = 'notice';
    // Two minutes with no confirmation: 12 pieces of 10 seconds after the first, all refused and dropped.
    await feed(server, 0, 15);
    for (let at = 15; at < 135; at += 10) await feed(server, at, 10);
    expect(sink.pieces).toHaveLength(0);
    expect(sink.calls).toBe(13);
    // Three more seconds, and the stream ends: the last short piece is refused too. Nothing was kept, and that is not a failure of the sink.
    await feed(server, 135, 3);
    endStream(server);
    expect(await promise).toMatchObject({ reason: 'STREAM_ENDED', piecesStored: 0, bytesReceived: 138 * 32_000 });
    expect(sink.calls).toBe(14);
  });

  it('closes the pieces queued behind a refused one up on its place, so the first piece kept is seq 0 and the next is seq 1', async () => {
    const { server, sink, promise } = await start();
    // The sink is busy: three pieces queue up behind the one in flight, which is then refused.
    sink.defer = true;
    await feed(server, 0, 46);
    expect(sink.calls).toBe(1);
    sink.release('notice');
    await settle();
    sink.release('stored');
    await settle();
    sink.release('stored');
    await settle();
    expect(sink.pieces.map((p) => [p.seq, p.lengthSeconds])).toEqual([
      [0, 15],
      [1, 15],
    ]);
    // Seconds 15 to 44 are the two pieces kept; seconds 0 to 14 are the one dropped.
    expect(sink.pieces.map((p) => p.bytes[44])).toEqual([15, 30]);
    sink.defer = false;
    endStream(server);
    expect((await promise).reason).toBe('STREAM_ENDED');
  });

  it('claims the start again at each try of a piece (a piece that waited for the sink began longer before the send), and drops it when a retry is then refused for want of the notice', async () => {
    const { server, sink, clock, promise } = await start();
    sink.answers.push('retry', 'notice');
    await feed(server, 0, 15);
    expect(sink.agos).toEqual([2000]);
    // The retry comes after the first backoff (a second), and the audio began a second longer before it.
    await clock.advance(1000);
    expect(sink.agos).toEqual([2000, 3000]);
    expect(sink.pieces).toHaveLength(0);
    // Dropped: the next piece (10 seconds) is the first one again.
    await feed(server, 15, 10);
    expect(sink.pieces.map((p) => [p.seq, p.lengthSeconds])).toEqual([[0, 10]]);
    endStream(server);
    expect(await promise).toMatchObject({ reason: 'STREAM_ENDED', piecesStored: 1 });
  });

  it('says how long before each send the audio of the piece began, with a margin for a message that is a second old', async () => {
    const { server, sink, clock, promise } = await start();
    await feed(server, 0, 15);
    // The messages arrived with the clock standing still, and the first holds the second before it: the piece began a second before the send, and the margin adds another.
    expect(sink.agos).toEqual([2000]);
    // A second piece, cut after the clock moved on, has its own start.
    await clock.advance(20_000);
    await feed(server, 15, 15);
    expect(sink.agos).toEqual([2000, 2000]);
    endStream(server);
    await promise;
  });
});
