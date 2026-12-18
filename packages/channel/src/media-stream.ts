// SPDX-License-Identifier: AGPL-3.0-only
// Streaming media helpers for Social channel publishers (#414): allow video adapters (YouTube, TikTok, LinkedIn, X,
// Meta, Instagram) to upload verified blobs up to 500 MB in bounded chunks or ReadableStreams without buffering the
// entire video in Node.js memory.

export interface MediaStream {
  size: number;
  chunks: AsyncIterable<Uint8Array>;
  close?: (() => Promise<void>) | undefined;
}

// Yields exact fixed-size chunks (last chunk 1..chunkSize bytes) from an arbitrary async chunk stream, holding at most
// one chunk buffer in memory at a time. Always closes the underlying iterator on completion, error, or early exit.
export async function* fixedMediaChunks(chunks: AsyncIterable<Uint8Array>, chunkSize: number): AsyncGenerator<Uint8Array> {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError('chunkSize must be a positive safe integer');
  }
  const iterator = chunks[Symbol.asyncIterator]();
  let buf = new Uint8Array(chunkSize);
  let filled = 0;
  try {
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      const piece = step.value;
      let offset = 0;
      while (offset < piece.byteLength) {
        const take = Math.min(chunkSize - filled, piece.byteLength - offset);
        buf.set(piece.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === chunkSize) {
          yield buf;
          buf = new Uint8Array(chunkSize);
          filled = 0;
        }
      }
    }
    if (filled > 0) {
      yield buf.subarray(0, filled);
    }
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
}

// Yields contiguous slices of exact requested byte lengths in order (for TikTok chunks with larger final chunk or
// LinkedIn uploadInstructions parts), holding at most one part buffer in memory at a time. Drains to EOF BEFORE
// yielding the final part so any trailing integrity check (openVerified) runs before the final part leaves the worker.
export async function* rangedMediaChunks(chunks: AsyncIterable<Uint8Array>, partSizes: readonly number[]): AsyncGenerator<Uint8Array> {
  const iterator = chunks[Symbol.asyncIterator]();
  let current: Uint8Array | null = null;
  let currentOffset = 0;
  try {
    for (let i = 0; i < partSizes.length; i += 1) {
      const partSize = partSizes[i] as number;
      if (!Number.isSafeInteger(partSize) || partSize < 1) {
        throw new RangeError('part size must be a positive safe integer');
      }
      const out = new Uint8Array(partSize);
      let written = 0;
      while (written < partSize) {
        if (!current || currentOffset >= current.byteLength) {
          const step = await iterator.next();
          if (step.done) {
            throw new Error(`media stream ended early: expected ${partSize} bytes in part, got ${written}`);
          }
          current = step.value;
          currentOffset = 0;
          if (current.byteLength === 0) continue;
        }
        const take = Math.min(partSize - written, current.byteLength - currentOffset);
        out.set(current.subarray(currentOffset, currentOffset + take), written);
        written += take;
        currentOffset += take;
      }
      // On the final part, drain to EOF before yielding so any trailing sha256 check fails before upload completes.
      if (i === partSizes.length - 1) {
        if (current && currentOffset < current.byteLength) {
          throw new Error('media stream had trailing bytes past declared part sizes');
        }
        for (;;) {
          const step = await iterator.next();
          if (step.done) break;
          if (step.value.byteLength > 0) {
            throw new Error('media stream had trailing bytes past declared part sizes');
          }
        }
      }
      yield out;
    }
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
}

// Collects a bounded media stream into a single Uint8Array (for small files <= maxBytes where an API takes one body).
export async function collectBoundedStream(chunks: AsyncIterable<Uint8Array>, expectedSize: number, maxBytes: number): Promise<Uint8Array> {
  if (expectedSize > maxBytes) {
    const it = chunks[Symbol.asyncIterator]();
    await it.return?.().catch(() => undefined);
    throw new RangeError(`stream size ${expectedSize} exceeds cap ${maxBytes}`);
  }
  const out = new Uint8Array(expectedSize);
  let offset = 0;
  const iterator = chunks[Symbol.asyncIterator]();
  try {
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      const piece = step.value;
      if (offset + piece.byteLength > expectedSize) {
        throw new Error('media stream exceeded declared size');
      }
      out.set(piece, offset);
      offset += piece.byteLength;
    }
    if (offset !== expectedSize) {
      throw new Error(`media stream ended early: expected ${expectedSize} bytes, got ${offset}`);
    }
    return out;
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
}

// Wraps an AsyncIterable<Uint8Array> as a Web ReadableStream for Node fetch streaming uploads (duplex: 'half').
export function mediaChunksToReadableStream(chunks: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = chunks[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const step = await iterator.next();
        if (step.done) {
          controller.close();
          return;
        }
        controller.enqueue(step.value);
      } catch (error) {
        await iterator.return?.().catch(() => undefined);
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.().catch(() => undefined);
    },
  });
}

// Closes an unopened or partially consumed MediaStream cleanly.
export async function closeMediaStream(media: MediaStream | null | undefined): Promise<void> {
  if (!media) return;
  await media.close?.().catch(() => undefined);
  const iterator = media.chunks[Symbol.asyncIterator]();
  await iterator.return?.().catch(() => undefined);
}
