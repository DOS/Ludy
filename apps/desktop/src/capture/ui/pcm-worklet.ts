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
const EMPTY_BYTES = new Uint8Array(0);

export function registerPcmWorklet(): void {
  class PcmLoopbackProcessor extends AudioWorkletProcessor {
    private readonly queue: Float32Array[] = [];
    private offset = 0;
    private queuedSamples = 0;
    private tailBytes: Uint8Array = EMPTY_BYTES;

    constructor() {
      super();
      this.port.onmessage = (event: MessageEvent<ArrayBuffer | { type?: string }>) => {
        const msg = event.data as unknown;
        if (msg && typeof msg === 'object' && 'type' in msg && (msg as { type?: unknown }).type === 'clear') {
          this.queue.length = 0;
          this.offset = 0;
          this.queuedSamples = 0;
          this.tailBytes = EMPTY_BYTES;
          return;
        }
        if (!msg || typeof (msg as ArrayBuffer).byteLength !== 'number') return;
        const incoming = ArrayBuffer.isView(msg)
          ? new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength)
          : new Uint8Array(msg as ArrayBuffer);
        if (incoming.byteLength === 0) return;

        // Carry over 0..3 trailing bytes across odd pipe splits so complete 16-bit stereo frames (4 bytes) never slip channels.
        const tailLen = this.tailBytes.byteLength;
        const totalBytes = tailLen + incoming.byteLength;
        if (totalBytes < 4) {
          const nextTail = new Uint8Array(totalBytes);
          if (tailLen > 0) nextTail.set(this.tailBytes, 0);
          nextTail.set(incoming, tailLen);
          this.tailBytes = nextTail;
          return;
        }

        const alignedBytes = totalBytes - (totalBytes % 4);
        const remBytes = totalBytes - alignedBytes;
        let view: Int16Array;
        if (tailLen === 0 && incoming.byteOffset % 2 === 0) {
          view = new Int16Array(incoming.buffer, incoming.byteOffset, alignedBytes / 2);
          this.tailBytes = remBytes > 0 ? incoming.slice(alignedBytes) : EMPTY_BYTES;
        } else {
          const combined = new Uint8Array(alignedBytes);
          if (tailLen > 0) combined.set(this.tailBytes, 0);
          const takeFromIncoming = alignedBytes - tailLen;
          combined.set(incoming.subarray(0, takeFromIncoming), tailLen);
          view = new Int16Array(combined.buffer, 0, alignedBytes / 2);
          this.tailBytes = remBytes > 0 ? incoming.slice(takeFromIncoming) : EMPTY_BYTES;
        }

        const startSample = view.length > MAX_QUEUED_SAMPLES ? view.length - MAX_QUEUED_SAMPLES : 0;
        const floats = new Float32Array(view.length - startSample);
        for (let i = 0; i < floats.length; i++) {
          floats[i] = (view[startSample + i] ?? 0) / 32768;
        }
        this.queue.push(floats);
        this.queuedSamples += floats.length;

        // Trim oldest queued samples while keeping stereo L/R alignment (even sample count).
        while (this.queuedSamples > MAX_QUEUED_SAMPLES && this.queue.length > 0) {
          const head = this.queue[0]!;
          const remainingInHead = head.length - this.offset;
          const excess = this.queuedSamples - MAX_QUEUED_SAMPLES;
          if (remainingInHead <= excess) {
            this.queue.shift();
            this.offset = 0;
            this.queuedSamples -= Math.max(0, remainingInHead);
          } else {
            const trim = Math.min(remainingInHead, excess + (excess % 2));
            this.offset += trim;
            this.queuedSamples -= trim;
            if (this.offset >= head.length) {
              this.queue.shift();
              this.offset = 0;
            }
          }
        }
      };
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      const output = outputs[0];
      if (!output) return true;
      const left = output[0];
      const right = output[1];
      if (!left) return true;
      const frames = left.length;
      for (let i = 0; i < frames; i++) {
        let l = 0;
        let r = 0;
        while (this.queue.length > 0) {
          const head = this.queue[0]!;
          if (this.offset + 1 < head.length) {
            l = head[this.offset] ?? 0;
            r = head[this.offset + 1] ?? l;
            this.offset += 2;
            this.queuedSamples = Math.max(0, this.queuedSamples - 2);
            if (this.offset >= head.length) {
              this.queue.shift();
              this.offset = 0;
            }
            break;
          }
          const leftover = head.length - this.offset;
          if (leftover > 0) {
            this.queuedSamples = Math.max(0, this.queuedSamples - leftover);
          }
          this.queue.shift();
          this.offset = 0;
        }
        left[i] = l;
        if (right) right[i] = r;
      }
      return true;
    }
  }

  registerProcessor(PCM_WORKLET_NAME, PcmLoopbackProcessor);
}

if (typeof registerProcessor === 'function') {
  registerPcmWorklet();
}
