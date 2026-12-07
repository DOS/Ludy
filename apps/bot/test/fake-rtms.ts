// SPDX-License-Identifier: AGPL-3.0-only
// A scripted Zoom RTMS server for crove-bot's tests (L4b-4, #6082): sockets that speak the signaling and media handshakes as Zoom's pages describe them, a manual clock, and a sink that answers as told. No network.
import type { BotGrant } from '../src/grant.ts';
import { SAMPLE_RATE, type ChunkSink, type Clock, type Piece, type SinkReply, type SocketLike } from '../src/session.ts';

export const SIGNALING_URL = 'wss://rtms-sig.zoom.us:443/stream-secret-path';
export const MEDIA_URL = 'wss://rtms-media.zoom.us:443/media-secret-path';
export const MEETING_UUID = 'meeting-uuid-secret-abc==';
export const STREAM_ID = 'stream-id-secret-xyz';
export const SIGNATURE = 'signature-secret-0123456789abcdef';
export const SINK_TOKEN = 'sink-token-secret-0123456789abcdef';
export const SECRETS = [SIGNALING_URL, MEDIA_URL, MEETING_UUID, STREAM_ID, SIGNATURE, SINK_TOKEN, 'stream-secret-path', 'media-secret-path'];

export const grantOf = (nowMs: number, over: Partial<BotGrant> = {}): BotGrant => ({
  stream: { serverUrl: SIGNALING_URL, meetingUuid: MEETING_UUID, streamId: STREAM_ID, signature: SIGNATURE },
  sinkToken: SINK_TOKEN,
  expiresAtMs: nowMs + 3600_000,
  maxSeconds: 3600,
  ...over,
});

export class ManualClock implements Clock {
  t = 1_800_000_000_000;
  private nextId = 1;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  now(): number {
    return this.t;
  }
  setTimer(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  }
  clearTimer(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  }
  pending(): number {
    return this.timers.length;
  }
  // Moves time forward, running every timer that falls due in order, and lets the promises they wake run.
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer.id !== due.id);
      this.t = Math.max(this.t, due.at);
      due.fn();
      await settle();
    }
    this.t = target;
    await settle();
  }
}

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

export class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((text: string) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  // Set by a test to say the socket's own connect was refused by the egress guard.
  egressRefused = false;
  readonly address: string;
  private readonly server: FakeRtms;
  constructor(address: string, server: FakeRtms) {
    this.address = address;
    this.server = server;
  }
  send(data: string): void {
    const message = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(message);
    this.server.onClient(this, message);
  }
  close(): void {
    this.closed = true;
  }
  // The server's side.
  deliver(message: Record<string, unknown> | string): void {
    this.onmessage?.(typeof message === 'string' ? message : JSON.stringify(message));
  }
  drop(): void {
    this.onclose?.();
  }
}

export interface ServerScript {
  // The status code of the signaling answer, and of the media answer.
  signalingStatus?: number;
  mediaStatus?: number;
  // The media address the signaling answer carries.
  mediaAddress?: string;
  // Answer nothing to a handshake.
  silent?: boolean;
}

export class FakeRtms {
  readonly sockets: FakeSocket[] = [];
  script: ServerScript = {};
  readonly addresses: string[] = [];
  connect = (address: string): SocketLike => {
    const socket = new FakeSocket(address, this);
    this.sockets.push(socket);
    this.addresses.push(address);
    queueMicrotask(() => socket.onopen?.());
    return socket;
  };
  signaling(): FakeSocket[] {
    return this.sockets.filter((socket) => socket.address === SIGNALING_URL);
  }
  media(): FakeSocket[] {
    return this.sockets.filter((socket) => socket.address !== SIGNALING_URL);
  }
  last(kind: 'signaling' | 'media'): FakeSocket {
    const list = kind === 'signaling' ? this.signaling() : this.media();
    return list[list.length - 1] as FakeSocket;
  }
  onClient(socket: FakeSocket, message: Record<string, unknown>): void {
    if (this.script.silent) return;
    if (message.msg_type === 1) {
      const status = this.script.signalingStatus ?? 0;
      socket.deliver({
        msg_type: 2,
        protocol_version: 2,
        sequence: 0,
        status_code: status,
        reason: status === 0 ? '' : 'refused',
        ...(status === 0 ? { media_server: { server_urls: { audio: this.script.mediaAddress ?? MEDIA_URL, all: this.script.mediaAddress ?? MEDIA_URL } } } : {}),
      });
    } else if (message.msg_type === 3) {
      const status = this.script.mediaStatus ?? 0;
      socket.deliver({ msg_type: 4, protocol_version: 2, sequence: 0, status_code: status, reason: status === 0 ? '' : 'refused', media_params: { audio: { sample_rate: 1, channel: 1, codec: 1 } } });
    }
  }
}

// One second of audio: 16 kHz mono, 16-bit samples, whose bytes carry the second's number so a test can tell the pieces apart.
export const second = (n: number): Uint8Array => {
  const bytes = new Uint8Array(SAMPLE_RATE * 2);
  bytes.fill(n % 251);
  return bytes;
};
export const audioMessage = (bytes: Uint8Array, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  msg_type: 14,
  protocol_version: 2,
  content: { user_id: 0, user_name: '', source: 1, data: Buffer.from(bytes).toString('base64'), length: bytes.byteLength, timestamp: 1_800_000_000_000, ...over },
});

export class FakeSink implements ChunkSink {
  readonly pieces: Piece[] = [];
  readonly answers: SinkReply[] = [];
  // How long before each call the audio of the piece began, as the session said it (every call, kept or not).
  readonly agos: number[] = [];
  default: SinkReply = 'stored';
  // Off: a stored piece is counted (`stored`) but not kept, for a test that sends hundreds of them.
  keepPieces = true;
  stored = 0;
  // Never answers, as a hung endpoint.
  hang = false;
  // Answers only when the test says so (release), as a request that is on its way.
  defer = false;
  readonly held: Array<(answer: SinkReply) => void> = [];
  // Throws before it returns a promise.
  throwSync = false;
  calls = 0;
  release(answer: SinkReply): void {
    this.held.shift()?.(answer);
  }
  private keep(answer: SinkReply, piece: Piece): void {
    if (answer !== 'stored' && answer !== 'duplicate') return;
    this.stored += 1;
    if (this.keepPieces) this.pieces.push(piece);
  }
  send(piece: Piece, startedAgoMs = 0): Promise<SinkReply> {
    this.calls += 1;
    this.agos.push(startedAgoMs);
    if (this.throwSync) throw new Error('sink exploded wss://rtms-media.zoom.us:443/media-secret-path');
    if (this.hang) return new Promise(() => undefined);
    if (this.defer) {
      return new Promise((resolve) => {
        this.held.push((answer) => {
          this.keep(answer, piece);
          resolve(answer);
        });
      });
    }
    const answer = this.answers.shift() ?? this.default;
    this.keep(answer, piece);
    return Promise.resolve(answer);
  }
}
