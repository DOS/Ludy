// SPDX-License-Identifier: AGPL-3.0-only
// One Zoom Realtime Media Streams (RTMS) audio stream for one meeting (L4b-4, #6082, ADR-0052). It connects to the signaling server of the grant, completes the signaling and the media handshake, reads the audio,
// cuts it into pieces of PIECE_SECONDS, wraps each in a WAV file and hands it to the sink (the kernel's chunk endpoint, #6081, behind an interface here). Nothing is stored, and nothing but numbers and fixed words
// is ever logged: never an address, a stream id, a meeting id, a signature or the grant.
//
// The wire is read from Zoom's own pages (read 2026-12-02, developers.zoom.us/docs/rtms/meetings/work-with-streams and /media): a signaling WebSocket and a media WebSocket, JSON text frames, `msg_type` numbers, audio as
// base64 in `content.data`, a keep-alive every 10 seconds. What the pages do not say is marked below and has to be confirmed on a real account (#6084): whether `signature` is hex or base64 (the kernel computes it, so
// this reader treats it as an opaque string), the media address's lifetime, and the real frame sizes.
//
// What bounds it: a message larger than MAX_MESSAGE_CHARS ends the session (checked when the runtime hands it over: the runtime's own limit on a single frame, about 128 MiB in Node's WebSocket, and the container's memory limit bound what is received before that); the audio waiting for the sink is held to MAX_BUFFERED_BYTES and the session ends (BACKPRESSURE) when the sink cannot keep up; a grant that
// expires, a maximum length, an abort signal and a sink that refuses the grant all end it. A refused grant ends the stream at once: both sockets are closed and nothing more is sent.
import { hostAllowed } from './grant.ts';
import type { BotGrant } from './grant.ts';
import { WAV_HEADER_BYTES, wavOfPcm16 } from './wav.ts';

const MSG = {
  SIGNALING_REQ: 1,
  SIGNALING_RESP: 2,
  MEDIA_REQ: 3,
  MEDIA_RESP: 4,
  READY_ACK: 7,
  STREAM_STATE: 8,
  SESSION_STATE: 9,
  KEEP_ALIVE_REQ: 12,
  KEEP_ALIVE_RESP: 13,
  AUDIO: 14,
} as const;

// Audio as asked of Zoom: mixed (data_opt 1), mono, 16 kHz (sample_rate 1), raw (content_type 2), L16 (codec 1), one message a second (send_rate 1000; the page allows multiples of 20 up to 1000).
export const SAMPLE_RATE = 16_000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
const PIECE_SECONDS = 15;
export const PIECE_BYTES = PIECE_SECONDS * BYTES_PER_SECOND;
// While the kernel still says the recorder has not confirmed the notice (BOT_NOTICE_PENDING), the audio is not kept: it is thrown away and a short piece is tried instead, so the first piece taken after the
// confirmation is at most this long (the pieces are polls; each costs the kernel one request, at most 6 a minute, under its limit of 12).
const PROBE_SECONDS = 10;
const PROBE_BYTES = PROBE_SECONDS * BYTES_PER_SECOND;
// Zoom sends a message a second, so audio that arrives now was spoken up to a second ago. A piece claims to have started this much earlier than the first message it holds: the kernel then refuses a piece that
// might hold a word from before the notice (it never accepts one on a guess in the other direction).
const FRAME_MARGIN_MS = 1_000;
// The longest a piece's start can be claimed to lie back: the kernel's own window for pieces (LIVE_CHUNK_WINDOW_SECONDS).
const MAX_STARTED_AGO_MS = (4 * 3600 + 15 * 60) * 1000;
// A message of L16 audio is at most 128 KiB before base64 (Zoom's page); with the base64 and the JSON around it, anything above this is not Zoom's.
const MAX_MESSAGE_CHARS = 256 * 1024;
// Eight pieces: two minutes of audio waiting for the sink.
const MAX_BUFFERED_BYTES = 8 * PIECE_BYTES;
const HANDSHAKE_TIMEOUT_MS = 10_000;
// Zoom's reconnect window for a lost signaling connection is about a minute; the backoff starts at 3 seconds, doubles and stops at 30.
const RECONNECT_WINDOW_MS = 60_000;
const RECONNECT_FIRST_MS = 3_000;
const RECONNECT_CAP_MS = 30_000;
// Zoom sends a keep-alive every 10 seconds; 65 seconds of silence on a started stream is a lost one (the page's own figure).
const SILENCE_MS = 65_000;
const SINK_RETRY_FIRST_MS = 1_000;
const SINK_RETRY_CAP_MS = 8_000;
const SINK_ATTEMPTS = 5;
// The kernel keeps 1000 pieces of a meeting (sequence numbers 0 to 999: 4 h 10 min of 15 s pieces) and refuses the rest, while a grant may last up to 4 h 15 min: the bot ends at its 1000th piece instead of sending one more.
const MAX_PIECES = 1_000;
// Every good handshake resets `attempts`, so a peer that handshakes and then drops would be reconnected to for the whole grant: the reconnects of one run are counted apart and capped.
const MAX_RECONNECTS = 20;
// A sink that does not answer a piece in this time has failed it (a retry): a hung endpoint must not hold the session, or its end, forever.
const SINK_TIMEOUT_MS = 15_000;
// Fatal handshake answers: invalid stream id (2), invalid signature (3), invalid message type (1), invalid payload (4), audio not supported (9), invalid media parameters (14, 17 to 24), a handshake before signaling (51)
// and a mismatch of format (52). 8, 16, 45 and the rest are tried again.
const FATAL_STATUS = new Set([1, 2, 3, 4, 9, 14, 17, 18, 19, 20, 21, 22, 23, 24, 51, 52]);

export type EndReason =
  | 'STREAM_ENDED'
  | 'STREAM_LOST'
  | 'GRANT_REFUSED'
  | 'GRANT_EXPIRED'
  | 'MAX_DURATION'
  | 'HANDSHAKE_REFUSED'
  | 'BAD_SERVER_URL'
  | 'BACKPRESSURE'
  | 'MESSAGE_TOO_LARGE'
  | 'SINK_FAILED'
  | 'CHUNK_REJECTED'
  | 'ABORTED';

// What the sink says of a piece: stored (or already there: a retry of the same sequence number), refused (the grant is spent, revoked or the meeting is closed: stop), or a failure worth trying again.
// `notice`: the recorder has not confirmed the notice in the call yet, or the piece holds audio from before it: the kernel kept nothing, and the audio is not sent again (it is dropped, and the session goes on).
// `rejected` is a request the kernel called malformed (400): not a spent grant, so it ends the run with its own reason. A retry may carry how long the kernel asked to wait (`retry-after`).
export type SinkAnswer = 'stored' | 'duplicate' | 'refused' | 'rejected' | 'retry' | 'notice';
export type SinkReply = SinkAnswer | { answer: 'retry'; afterMs: number };
export interface Piece {
  seq: number;
  lengthSeconds: number;
  // A self-contained WAV file.
  bytes: Uint8Array;
  // When the first sample of the piece arrived, by the session's clock (the bot's own clock is never compared with the kernel's: the sink sends how long ago it was, `startedAgoMs`).
  startedAtMs: number;
}
export interface ChunkSink {
  // `startedAgoMs`: how long before this call the audio of the piece began (counted up with FRAME_MARGIN_MS), for the kernel's notice gate.
  send(piece: Piece, startedAgoMs: number): Promise<SinkReply>;
}

// The one socket shape the session needs; the real one wraps the runtime's global WebSocket (realSocket), the tests use a scripted one.
export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((text: string) => void) | null;
  onclose: (() => void) | null;
}
type Connect = (address: string) => SocketLike;

export interface Clock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}
const realClock: Clock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function realSocket(address: string): SocketLike {
  const socket = new WebSocket(address);
  const wrapped: SocketLike = {
    send: (data) => socket.send(data),
    close: () => socket.close(),
    onopen: null,
    onmessage: null,
    onclose: null,
  };
  socket.onopen = () => wrapped.onopen?.();
  // Binary frames are not part of the audio path (it is JSON text); they are dropped.
  socket.onmessage = (event) => {
    if (typeof event.data === 'string') wrapped.onmessage?.(event.data);
  };
  socket.onclose = () => wrapped.onclose?.();
  socket.onerror = () => wrapped.onclose?.();
  return wrapped;
}

// The only things that are ever logged: a fixed word and a number.
type LogEvent = 'connecting' | 'handshake_ok' | 'streaming' | 'reconnect' | 'piece_stored' | 'frame_dropped' | 'ended';
export interface SessionDeps {
  connect: Connect;
  sink: ChunkSink;
  allowedHosts: readonly string[];
  // The egress pre-check (egress.ts) for each stream address, before its socket is opened: false ends the run as BAD_SERVER_URL, a rejection counts as a failed connection. Unset in the tests that do not need it.
  checkAddress?: (address: string) => Promise<boolean>;
  clock?: Clock;
  signal?: AbortSignal;
  log?: (event: LogEvent, value?: number) => void;
}
export interface SessionResult {
  reason: EndReason;
  piecesStored: number;
  framesDropped: number;
  bytesReceived: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export async function runSession(grant: BotGrant, deps: SessionDeps): Promise<SessionResult> {
  const clock = deps.clock ?? realClock;
  const log = deps.log ?? (() => undefined);
  let ended: EndReason | null = null;
  let finish: (reason: EndReason) => void = () => undefined;
  const done = new Promise<EndReason>((resolve) => {
    finish = resolve;
  });
  let signaling: SocketLike | null = null;
  let media: SocketLike | null = null;
  const timers = new Set<unknown>();
  let streaming = false;
  let attempts = 0;
  let reconnects = 0;
  let lostSince: number | null = null;
  let reconnectTimer: unknown = null;
  let handshakeTimer: unknown = null;
  let silenceTimer: unknown = null;
  let sigSeq = 0;
  let medSeq = 0;
  // Audio: the piece being filled, the pieces waiting for the sink, and the counters.
  let current: Uint8Array[] = [];
  let currentBytes = 0;
  let queue: Piece[] = [];
  let queuedBytes = 0;
  let nextSeq = 0;
  // When the piece being filled began (the session's clock), and whether the kernel has refused audio for want of the notice since the last piece it kept.
  let currentStartMs = 0;
  let probing = false;
  let pumping = false;
  const state = { refused: false, rejected: false };
  let pumpDone: Promise<void> = Promise.resolve();
  let wake: (() => void) | null = null;
  let stored = 0;
  let dropped = 0;
  let received = 0;

  const timer = (fn: () => void, ms: number): unknown => {
    const handle = clock.setTimer(() => {
      timers.delete(handle);
      fn();
    }, ms);
    timers.add(handle);
    return handle;
  };
  const clear = (handle: unknown): void => {
    if (handle !== null) {
      clock.clearTimer(handle);
      timers.delete(handle);
    }
  };
  const detach = (socket: SocketLike | null): void => {
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      // A socket that cannot be closed is already gone.
    }
  };
  // Counts the connection attempts: a pre-check that answers after its attempt was dropped (a lost stream, a newer attempt) opens nothing.
  let attemptNo = 0;
  const closeSockets = (): void => {
    attemptNo += 1;
    detach(signaling);
    detach(media);
    signaling = null;
    media = null;
  };
  const end = (reason: EndReason): void => {
    if (ended) return;
    ended = reason;
    wake?.();
    closeSockets();
    for (const handle of timers) clock.clearTimer(handle);
    timers.clear();
    finish(reason);
  };

  const send = (socket: SocketLike | null, body: Record<string, unknown>): void => {
    try {
      socket?.send(JSON.stringify(body));
    } catch {
      // A socket that cannot send is closing; its close is handled.
    }
  };
  const nextSigSeq = () => (sigSeq += 1);
  const nextMedSeq = () => (medSeq += 1);

  // ---- The sink side: one piece at a time, in order.
  const sendPiece = (piece: Piece): Promise<SinkReply> =>
    new Promise<SinkReply>((resolve) => {
      const handle = clock.setTimer(() => resolve('retry'), SINK_TIMEOUT_MS);
      const settle = (answer: SinkReply): void => {
        clock.clearTimer(handle);
        resolve(answer);
      };
      // A sink that throws before it returns a promise has failed the piece too; its error, which could carry an address or a token, is dropped.
      Promise.resolve()
        .then(() => deps.sink.send(piece, Math.min(MAX_STARTED_AGO_MS, Math.max(0, clock.now() - piece.startedAtMs) + FRAME_MARGIN_MS)))
        .then(settle, () => settle('retry'));
    });
  // One piece with its retries: until it is stored or refused, the attempts are spent, or `stop` says so (then 'retry' and the piece stays queued).
  const deliverPiece = async (piece: Piece, stop: () => boolean): Promise<SinkAnswer> => {
    let answer: SinkAnswer = 'retry';
    // What the kernel asked for (`retry-after`) replaces the backoff of the next attempt, once.
    let askedMs: number | null = null;
    for (let attempt = 0; attempt < SINK_ATTEMPTS && answer === 'retry'; attempt += 1) {
      if (stop()) return 'retry';
      if (attempt > 0) {
        await sleep(askedMs ?? Math.min(SINK_RETRY_FIRST_MS * 2 ** (attempt - 1), SINK_RETRY_CAP_MS));
        askedMs = null;
        if (stop()) return 'retry';
      }
      const reply = await sendPiece(piece);
      if (typeof reply === 'string') answer = reply;
      else {
        answer = 'retry';
        askedMs = reply.afterMs;
      }
    }
    return answer;
  };
  const sleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const finishSleep = (): void => {
        wake = null;
        resolve();
      };
      const handle = timer(finishSleep, ms);
      wake = () => {
        clear(handle);
        finishSleep();
      };
    });
  const pump = (): void => {
    if (pumping) return;
    pumping = true;
    pumpDone = (async () => {
      try {
        while (queue.length > 0 && !ended) {
          const piece = queue[0] as Piece;
          const answer = await deliverPiece(piece, () => ended !== null);
          if (answer === 'refused') {
            // Even if the session ended first (the stream's own end), the refusal is the result: nothing more is sent.
            state.refused = true;
            return end('GRANT_REFUSED');
          }
          if (answer === 'rejected') {
            state.rejected = true;
            return end('CHUNK_REJECTED');
          }
          if (answer === 'retry') return ended ? undefined : end('SINK_FAILED');
          if (answer === 'notice') {
            // The notice is not confirmed (or this piece began before it): the piece is thrown away, never sent again, and the pieces behind it close up on its place, since the kernel wants the first
            // piece (seq 0, which carries the container header) before any other. The session goes on, bounded by the grant; the next piece is the next try.
            queue.shift();
            queuedBytes -= piece.bytes.byteLength;
            for (const later of queue) later.seq -= 1;
            nextSeq -= 1;
            probing = true;
            continue;
          }
          // Stored or already there: counted even if the session ended while the piece was on its way, so the last flush does not send it again.
          queue.shift();
          queuedBytes -= piece.bytes.byteLength;
          stored += 1;
          probing = false;
          log('piece_stored', piece.seq);
        }
      } finally {
        pumping = false;
      }
    })();
  };
  const cutPiece = (pcm: Uint8Array, startedAtMs: number): void => {
    const bytes = wavOfPcm16(pcm, SAMPLE_RATE);
    queue.push({ seq: nextSeq, lengthSeconds: Math.round(pcm.byteLength / BYTES_PER_SECOND), bytes, startedAtMs });
    nextSeq += 1;
    queuedBytes += bytes.byteLength;
    pump();
    // The kernel takes no more than MAX_PIECES: this was the last piece it will keep, so the run ends here (and cuts nothing after it).
    if (nextSeq >= MAX_PIECES) end('MAX_DURATION');
  };
  const takeCurrent = (): Uint8Array => {
    const all = new Uint8Array(currentBytes);
    let offset = 0;
    for (const part of current) {
      all.set(part, offset);
      offset += part.byteLength;
    }
    current = [];
    currentBytes = 0;
    return all;
  };
  const addAudio = (bytes: Uint8Array): void => {
    received += bytes.byteLength;
    const now = clock.now();
    // The audio that arrives now ends now: a piece that starts with it began that much earlier.
    if (currentBytes === 0) currentStartMs = now - (bytes.byteLength / BYTES_PER_SECOND) * 1000;
    current.push(bytes);
    currentBytes += bytes.byteLength;
    // Short pieces while the kernel is refusing audio for want of the notice: little is lost between the confirmation and the first piece it keeps.
    const size = probing ? PROBE_BYTES : PIECE_BYTES;
    while (currentBytes >= size) {
      const all = takeCurrent();
      cutPiece(all.subarray(0, size), currentStartMs);
      const rest = all.subarray(size);
      if (rest.byteLength > 0) {
        current = [rest];
        currentBytes = rest.byteLength;
        currentStartMs = now - (rest.byteLength / BYTES_PER_SECOND) * 1000;
      }
    }
    if (queuedBytes + currentBytes > MAX_BUFFERED_BYTES) end('BACKPRESSURE');
  };

  // ---- The stream side.
  const armSilence = (): void => {
    clear(silenceTimer);
    silenceTimer = timer(() => lost(), SILENCE_MS);
  };
  const lost = (): void => {
    if (ended) return;
    streaming = false;
    closeSockets();
    clear(handshakeTimer);
    clear(silenceTimer);
    const now = clock.now();
    lostSince ??= now;
    if (now - lostSince >= RECONNECT_WINDOW_MS || reconnects >= MAX_RECONNECTS) return end('STREAM_LOST');
    reconnects += 1;
    const wait = Math.min(RECONNECT_FIRST_MS * 2 ** attempts, RECONNECT_CAP_MS);
    attempts += 1;
    log('reconnect', attempts);
    reconnectTimer = timer(() => connectSignaling(), wait);
  };
  const keepAlive = (socket: SocketLike | null, message: Record<string, unknown>): void => {
    if (typeof message.timestamp === 'number') send(socket, { msg_type: MSG.KEEP_ALIVE_RESP, timestamp: message.timestamp });
  };
  const parse = (text: string): Record<string, unknown> | null => {
    if (text.length > MAX_MESSAGE_CHARS) {
      end('MESSAGE_TOO_LARGE');
      return null;
    }
    try {
      const value: unknown = JSON.parse(text);
      return isRecord(value) ? value : null;
    } catch {
      return null;
    }
  };

  const onSignaling = (text: string): void => {
    const message = parse(text);
    if (!message || ended) return;
    if (streaming) armSilence();
    switch (message.msg_type) {
      case MSG.SIGNALING_RESP: {
        const status = typeof message.status_code === 'number' ? message.status_code : -1;
        if (status !== 0) return FATAL_STATUS.has(status) ? end('HANDSHAKE_REFUSED') : lost();
        const servers = isRecord(message.media_server) && isRecord(message.media_server.server_urls) ? message.media_server.server_urls : {};
        const address = servers.audio;
        // The address Zoom answers with is held to the same allowlist as the grant's own.
        if (typeof address !== 'string' || !hostAllowed(address, deps.allowedHosts)) return end('BAD_SERVER_URL');
        log('handshake_ok');
        connectMedia(address);
        return;
      }
      case MSG.KEEP_ALIVE_REQ:
        return keepAlive(signaling, message);
      case MSG.STREAM_STATE:
        // Terminated (4): the stream is over.
        if (message.state === 4) end('STREAM_ENDED');
        return;
      case MSG.SESSION_STATE:
        // Stopped (5): the meeting's streaming session is over.
        if (message.state === 5) end('STREAM_ENDED');
        return;
      default:
    }
  };
  const onMedia = (text: string): void => {
    const message = parse(text);
    if (!message || ended) return;
    if (streaming) armSilence();
    switch (message.msg_type) {
      case MSG.MEDIA_RESP: {
        const status = typeof message.status_code === 'number' ? message.status_code : -1;
        if (status !== 0) return FATAL_STATUS.has(status) ? end('HANDSHAKE_REFUSED') : lost();
        streaming = true;
        attempts = 0;
        lostSince = null;
        clear(handshakeTimer);
        armSilence();
        send(signaling, { msg_type: MSG.READY_ACK, rtms_stream_id: grant.stream.streamId });
        log('streaming');
        return;
      }
      case MSG.KEEP_ALIVE_REQ:
        return keepAlive(media, message);
      case MSG.AUDIO: {
        const content = isRecord(message.content) ? message.content : null;
        const data = content?.data;
        if (typeof data !== 'string' || data.length === 0 || data.length > MAX_MESSAGE_CHARS) {
          dropped += 1;
          log('frame_dropped', dropped);
          return;
        }
        const decoded = Buffer.from(data, 'base64');
        // Node's decoder skips what is not base64; a frame that does not decode back to what was sent is not Zoom's audio.
        const bytes = decoded.toString('base64') === data ? new Uint8Array(decoded) : new Uint8Array(0);
        // `length` is the size before base64: a frame that disagrees with it, or is not whole 16-bit samples, is dropped.
        if ((typeof content?.length === 'number' && content.length !== bytes.byteLength) || bytes.byteLength === 0 || bytes.byteLength % 2 !== 0) {
          dropped += 1;
          log('frame_dropped', dropped);
          return;
        }
        addAudio(bytes);
        return;
      }
      default:
    }
  };

  // A connect that throws is a connection that failed.
  const open = (address: string): SocketLike | null => {
    try {
      return deps.connect(address);
    } catch {
      return null;
    }
  };
  // Opens the socket once the egress pre-check (when there is one) has passed it; the caller's `attach` runs with the socket, in the same turn when there is no pre-check.
  const openChecked = (address: string, attach: (socket: SocketLike) => void): void => {
    const check = deps.checkAddress;
    const openNow = (): void => {
      const socket = open(address);
      if (!socket) return lost();
      attach(socket);
    };
    if (!check) return openNow();
    const mine = attemptNo;
    void Promise.resolve()
      .then(() => check(address))
      .then(
        (isPublic) => {
          if (ended || mine !== attemptNo) return;
          if (!isPublic) return end('BAD_SERVER_URL');
          openNow();
        },
        () => {
          if (!ended && mine === attemptNo) lost();
        },
      );
  };
  const connectMedia = (address: string): void => {
    detach(media);
    medSeq = 0;
    openChecked(address, attachMedia);
  };
  const attachMedia = (socket: SocketLike): void => {
    media = socket;
    socket.onopen = () => {
      send(socket, {
        msg_type: MSG.MEDIA_REQ,
        protocol_version: 2,
        sequence: nextMedSeq(),
        meeting_uuid: grant.stream.meetingUuid,
        rtms_stream_id: grant.stream.streamId,
        signature: grant.stream.signature,
        media_type: 1,
        media_params: { audio: { content_type: 2, sample_rate: 1, channel: 1, codec: 1, data_opt: 1, send_rate: 1000 } },
      });
    };
    socket.onmessage = onMedia;
    socket.onclose = () => lost();
  };
  const connectSignaling = (): void => {
    if (ended) return;
    closeSockets();
    sigSeq = 0;
    log('connecting');
    clear(handshakeTimer);
    // The handshake timer covers the pre-check as well, so a hung lookup is a lost stream and not a hang.
    handshakeTimer = timer(() => lost(), HANDSHAKE_TIMEOUT_MS);
    openChecked(grant.stream.serverUrl, attachSignaling);
  };
  const attachSignaling = (socket: SocketLike): void => {
    signaling = socket;
    socket.onopen = () => {
      // buffer_data false: Zoom keeps up to 60 seconds of audio from before a client connects; none of it is wanted. (What is taken before the recorder's notice is confirmed is refused by the kernel and
      // dropped here: see SinkAnswer 'notice'. The kernel keeps no piece that began before the confirmation.)
      send(socket, {
        msg_type: MSG.SIGNALING_REQ,
        protocol_version: 2,
        sequence: nextSigSeq(),
        meeting_uuid: grant.stream.meetingUuid,
        rtms_stream_id: grant.stream.streamId,
        signature: grant.stream.signature,
        buffer_data: false,
      });
    };
    socket.onmessage = onSignaling;
    socket.onclose = () => lost();
  };

  // ---- Start.
  const expiry = grant.expiresAtMs - clock.now();
  if (expiry <= 0) return { reason: 'GRANT_EXPIRED', piecesStored: 0, framesDropped: 0, bytesReceived: 0 };
  timer(() => end('GRANT_EXPIRED'), expiry);
  timer(() => end('MAX_DURATION'), grant.maxSeconds * 1000);
  if (deps.signal) {
    if (deps.signal.aborted) end('ABORTED');
    else deps.signal.addEventListener('abort', () => { wake?.(); end('ABORTED'); }, { once: true });
  }
  if (!hostAllowed(grant.stream.serverUrl, deps.allowedHosts)) end('BAD_SERVER_URL');
  else connectSignaling();

  const reason = await done;
  clear(reconnectTimer);
  let final: EndReason = reason;
  // A stream that ended, was lost or reached its length leaves its audio so far: a piece still on its way is let finish, the last, shorter piece is cut and what waits is sent in order, each with the same retries as
  // while streaming. The first piece that is refused or cannot be sent ends the flush and is the result (a refused grant or a failed sink, not a quiet success). After a refusal, an expiry, an abort, a failed sink
  // or a full buffer nothing more is sent (and a sink that may be hung is not waited for).
  if (reason === 'STREAM_ENDED' || reason === 'STREAM_LOST' || reason === 'MAX_DURATION') {
    await pumpDone;
    if (state.refused) {
      final = 'GRANT_REFUSED';
    } else if (state.rejected) {
      final = 'CHUNK_REJECTED';
    } else {
      if (currentBytes >= BYTES_PER_SECOND && nextSeq < MAX_PIECES) {
        const bytes = wavOfPcm16(takeCurrent(), SAMPLE_RATE);
        queue.push({ seq: nextSeq, lengthSeconds: Math.round((bytes.byteLength - WAV_HEADER_BYTES) / BYTES_PER_SECOND), bytes, startedAtMs: currentStartMs });
        nextSeq += 1;
      }
      if (queue.length > 0) {
        const isExpired = (): boolean => clock.now() >= grant.expiresAtMs;
        const stopDrain = (): boolean => deps.signal?.aborted === true || isExpired();
        const drainEndReason = (): EndReason => (deps.signal?.aborted === true ? 'ABORTED' : isExpired() ? 'GRANT_EXPIRED' : 'SINK_FAILED');
        const remainingMs = grant.expiresAtMs - clock.now();
        const expiryTimer = remainingMs > 0 ? timer(() => wake?.(), remainingMs) : null;
        try {
          for (const piece of queue) {
            if (stopDrain()) {
              final = drainEndReason();
              break;
            }
            const answer = await deliverPiece(piece, stopDrain);
            if (answer === 'stored' || answer === 'duplicate') {
              stored += 1;
              log('piece_stored', piece.seq);
              continue;
            }
            if (answer === 'notice') {
              // Not kept for want of the notice: dropped, and the pieces behind it close up on its place, as in the pump.
              for (const later of queue) if (later.seq > piece.seq) later.seq -= 1;
              continue;
            }
            final = answer === 'refused' ? 'GRANT_REFUSED' : answer === 'rejected' ? 'CHUNK_REJECTED' : drainEndReason();
            break;
          }
        } finally {
          clear(expiryTimer);
        }
      }
    }
  }
  log('ended');
  return { reason: final, piecesStored: stored, framesDropped: dropped, bytesReceived: received };
}
