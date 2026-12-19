// SPDX-License-Identifier: AGPL-3.0-only
// AudioWorkletProcessor feeding 48 kHz interleaved Int16 WASAPI process-loopback PCM frames into WebAudio AudioContext.
// Wrapped in a registration function so importing PCM_WORKLET_NAME in Node/Electron main or tests never touches AudioWorkletProcessor.

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}
declare function registerProcessor(name: string, processorCtor: new () => AudioWorkletProcessor): void;

export const PCM_WORKLET_NAME = 'pcm-loopback-processor';
// Bound queued PCM backlog to ~2 seconds of 48 kHz stereo (interleaved L/R Float32 samples).
export const MAX_QUEUED_SAMPLES = 48_000 * 2 * 2;
const MAX_QUEUED_BYTES = MAX_QUEUED_SAMPLES * 2;
const QUEUE_COMPACT_MIN_HEAD = 64;
const EMPTY_BYTES = new Uint8Array(0);

function clampSample(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value > 1) return 1;
  if (value < -1) return -1;
  return value === 0 ? 0 : value;
}

function zeroOutput(output: Float32Array[]): void {
  for (let ch = 0; ch < output.length; ch++) {
    const channel = output[ch];
    if (channel) {
      channel.fill(0);
    }
  }
}

function isNotSupportedError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  try {
    return 'name' in err && (err as { name?: unknown }).name === 'NotSupportedError';
  } catch {
    return false;
  }
}

export function registerPcmWorklet(): void {
  if (typeof registerProcessor !== 'function' || typeof AudioWorkletProcessor !== 'function') {
    return;
  }

  class PcmLoopbackProcessor extends AudioWorkletProcessor {
    private queue: Array<Float32Array | undefined> = [];
    private headIndex = 0;
    private offset = 0;
    private queuedSamples = 0;
    private tailBytes: Uint8Array = EMPTY_BYTES;
    private stopped = false;

    private clearQueue(): void {
      this.queue.length = 0;
      this.headIndex = 0;
      this.offset = 0;
      this.queuedSamples = 0;
      this.tailBytes = EMPTY_BYTES;
    }

    private advanceHead(): void {
      if (this.headIndex < this.queue.length) {
        this.queue[this.headIndex] = undefined;
        this.headIndex += 1;
      }
      this.offset = 0;
      if (this.headIndex >= this.queue.length) {
        this.queue.length = 0;
        this.headIndex = 0;
      } else if (this.headIndex >= QUEUE_COMPACT_MIN_HEAD && this.headIndex * 2 >= this.queue.length) {
        this.queue = this.queue.slice(this.headIndex);
        this.headIndex = 0;
      }
    }

    constructor() {
      super();
      this.port.onmessage = (event: MessageEvent<unknown>) => {
        if (this.stopped) return;
        const rawEvent: unknown = event;
        if (rawEvent === null || rawEvent === undefined || typeof rawEvent !== 'object') return;
        let msg: unknown;
        try {
          msg = (rawEvent as { data?: unknown }).data;
        } catch {
          return;
        }
        if (msg === null || msg === undefined) return;

        if (typeof msg === 'object') {
          let controlType: unknown;
          try {
            if ('type' in msg) {
              controlType = (msg as { type?: unknown }).type;
            }
          } catch {
            return;
          }
          if (controlType === 'stop') {
            this.stopped = true;
            this.clearQueue();
            return;
          }
          if (controlType === 'clear') {
            this.clearQueue();
            return;
          }
        }

        let incoming: Uint8Array;
        try {
          if (msg instanceof ArrayBuffer) {
            if ((msg as { detached?: unknown }).detached === true || msg.byteLength === 0) return;
            incoming = new Uint8Array(msg, 0, msg.byteLength);
          } else if (ArrayBuffer.isView(msg)) {
            const buf = msg.buffer;
            if (!(buf instanceof ArrayBuffer)) return;
            if ((buf as { detached?: unknown }).detached === true) return;
            if (msg.byteLength <= 0 || msg.byteOffset < 0 || msg.byteOffset + msg.byteLength > buf.byteLength) return;
            incoming = new Uint8Array(buf, msg.byteOffset, msg.byteLength);
          } else {
            return;
          }
        } catch {
          return;
        }
        if (incoming.byteLength === 0) return;

        // Carry over 0..3 trailing bytes across odd pipe splits so complete 16-bit stereo frames (4 bytes) never slip channels.
        let nextTail: Uint8Array;
        let floats: Float32Array;
        try {
          const tail = this.tailBytes;
          const tailLen = tail.byteLength;
          const totalBytes = tailLen + incoming.byteLength;
          if (totalBytes < 4) {
            const mergedTail = new Uint8Array(totalBytes);
            if (tailLen > 0) mergedTail.set(tail, 0);
            mergedTail.set(incoming, tailLen);
            this.tailBytes = mergedTail;
            return;
          }

          const alignedBytes = totalBytes - (totalBytes % 4);
          const remBytes = totalBytes - alignedBytes;
          const takeFromIncoming = alignedBytes - tailLen;
          nextTail = remBytes > 0 ? incoming.slice(takeFromIncoming) : EMPTY_BYTES;

          // Discard older bytes before allocating so oversized chunks cap peak allocation at MAX_QUEUED_BYTES.
          const skipBytes = alignedBytes > MAX_QUEUED_BYTES ? alignedBytes - MAX_QUEUED_BYTES : 0;
          const windowBytes = alignedBytes - skipBytes;

          let view: Int16Array;
          if (skipBytes >= tailLen) {
            const incomingStart = skipBytes - tailLen;
            const windowSlice = incoming.subarray(incomingStart, incomingStart + windowBytes);
            if (windowSlice.byteOffset % 2 === 0) {
              view = new Int16Array(windowSlice.buffer, windowSlice.byteOffset, windowBytes / 2);
            } else {
              const aligned = new Uint8Array(windowBytes);
              aligned.set(windowSlice, 0);
              view = new Int16Array(aligned.buffer, 0, windowBytes / 2);
            }
          } else {
            const combined = new Uint8Array(windowBytes);
            if (tailLen > 0) combined.set(tail, 0);
            combined.set(incoming.subarray(0, takeFromIncoming), tailLen);
            view = new Int16Array(combined.buffer, 0, windowBytes / 2);
          }

          floats = new Float32Array(view.length);
          for (let i = 0; i < floats.length; i++) {
            floats[i] = clampSample((view[i] ?? 0) / 32768);
          }
        } catch {
          return;
        }

        this.tailBytes = nextTail;
        if (floats.length >= MAX_QUEUED_SAMPLES) {
          this.queue.length = 0;
          this.headIndex = 0;
          this.offset = 0;
          this.queuedSamples = 0;
        }
        this.queue.push(floats);
        this.queuedSamples += floats.length;

        // Trim oldest queued samples while keeping stereo L/R alignment (even sample count).
        while (this.queuedSamples > MAX_QUEUED_SAMPLES && this.headIndex < this.queue.length) {
          const head = this.queue[this.headIndex];
          if (!head) {
            this.advanceHead();
            continue;
          }
          const remainingInHead = head.length - this.offset;
          const excess = this.queuedSamples - MAX_QUEUED_SAMPLES;
          if (remainingInHead <= excess) {
            this.advanceHead();
            this.queuedSamples = Math.max(0, this.queuedSamples - Math.max(0, remainingInHead));
          } else {
            const trim = Math.min(remainingInHead, excess + (excess % 2));
            this.offset += trim;
            this.queuedSamples = Math.max(0, this.queuedSamples - trim);
            if (this.offset >= head.length) {
              this.advanceHead();
            }
          }
        }
      };
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      if (this.stopped) {
        if (Array.isArray(outputs)) {
          for (let o = 0; o < outputs.length; o++) {
            const out = outputs[o];
            if (out) zeroOutput(out);
          }
        }
        return false;
      }
      const output = Array.isArray(outputs) ? outputs[0] : undefined;
      if (!output) return true;
      const left = output[0];
      const right = output[1];
      if (!left) {
        zeroOutput(output);
        return true;
      }
      const frames = left.length;
      for (let i = 0; i < frames; i++) {
        let l = 0;
        let r = 0;
        while (this.headIndex < this.queue.length) {
          const head = this.queue[this.headIndex];
          if (!head) {
            this.advanceHead();
            continue;
          }
          if (this.offset + 1 < head.length) {
            l = clampSample(head[this.offset] ?? 0);
            r = clampSample(head[this.offset + 1] ?? l);
            this.offset += 2;
            this.queuedSamples = Math.max(0, this.queuedSamples - 2);
            if (this.offset >= head.length) {
              this.advanceHead();
            }
            break;
          }
          const leftover = head.length - this.offset;
          if (leftover > 0) {
            this.queuedSamples = Math.max(0, this.queuedSamples - leftover);
          }
          this.advanceHead();
        }
        if (right) {
          left[i] = l;
          if (i < right.length) {
            right[i] = r;
          }
        } else {
          left[i] = clampSample((l + r) * 0.5);
        }
      }
      if (right && right.length > frames) {
        right.fill(0, frames);
      }
      for (let ch = 2; ch < output.length; ch++) {
        const extra = output[ch];
        if (extra) {
          extra.fill(0);
        }
      }
      return true;
    }
  }

  try {
    registerProcessor(PCM_WORKLET_NAME, PcmLoopbackProcessor);
  } catch (err: unknown) {
    if (isNotSupportedError(err)) {
      return;
    }
    throw err;
  }
}

if (typeof registerProcessor === 'function' && typeof AudioWorkletProcessor === 'function') {
  registerPcmWorklet();
}
