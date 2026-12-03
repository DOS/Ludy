// SPDX-License-Identifier: AGPL-3.0-only
// RTMS gives raw 16-bit little-endian PCM, which no audio reader can open without knowing its format. Each piece crove-bot hands on is therefore a self-contained WAV file (a 44 byte header, then the samples), so
// the kernel's live notes read a piece with no first-piece header to prepend (ADR-0052 L4a keeps the first MediaRecorder piece's header; a bot's pieces need none).

export const WAV_HEADER_BYTES = 44;

export function wavOfPcm16(pcm: Uint8Array, sampleRate: number, channels = 1): Uint8Array {
  const out = new Uint8Array(WAV_HEADER_BYTES + pcm.byteLength);
  const view = new DataView(out.buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) out[offset + i] = value.charCodeAt(i);
  };
  const byteRate = sampleRate * channels * 2;
  text(0, 'RIFF');
  view.setUint32(4, 36 + pcm.byteLength, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, pcm.byteLength, true);
  out.set(pcm, WAV_HEADER_BYTES);
  return out;
}
