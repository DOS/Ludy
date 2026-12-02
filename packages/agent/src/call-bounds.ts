// SPDX-License-Identifier: AGPL-3.0-only
// The bounds every call to the deployment's chat model carries (#5823), put on the model itself so no call site has to repeat them:
//   - a call that names no `maxOutputTokens` gets DEFAULT_MAX_OUTPUT_TOKENS, so its output side is bounded and priced (a call that names one keeps it);
//   - as the request leaves it tells the meter's call (noteModelRequest) that it went out and how large its prompt is, so a call a deadline then cuts off is settled at the input the
//     provider read instead of at zero.
// The estimate counts sizes only: the text of the prompt never leaves this function, and nothing of it reaches the meter.
import type { LanguageModelMiddleware } from 'ai';
import { DEFAULT_MAX_OUTPUT_TOKENS, noteModelRequest } from './meter.ts';

type CallOptions = Parameters<NonNullable<LanguageModelMiddleware['transformParams']>>[0]['params'];

// UTF-8 bytes per token. Vietnamese text and JSON are token-heavy, so this reads high on plain English text: an estimate is allowed to settle a cut-off call a little above what it used.
const BYTES_PER_TOKEN = 3;
// An image or a file part is billed by the provider by its own measure; a flat size stands in so one cut-off call is never settled at nothing.
const FILE_PART_TOKENS = 2_000;
const FILE_PART_TYPES = new Set(['file', 'reasoning-file', 'image']);

// Binary data inside a part (a tool result carrying bytes) is never serialised: a Uint8Array would become a map of its indexes, slow and far above what the provider reads.
const withoutBinary = (_key: string, value: unknown): unknown => (value instanceof Uint8Array || value instanceof ArrayBuffer ? '' : value);

function bytesOf(value: unknown): number {
  try {
    const json = JSON.stringify(value, withoutBinary);
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
  } catch {
    return 0;
  }
}

/** The tokens the prompt, the tools and the answer's schema of a call are estimated to hold. */
function estimateInputTokens(params: CallOptions): number {
  let bytes = 0;
  let files = 0;
  for (const message of params.prompt) {
    if (typeof message.content === 'string') {
      bytes += Buffer.byteLength(message.content, 'utf8');
      continue;
    }
    for (const part of message.content) {
      if (part.type === 'text') bytes += Buffer.byteLength(part.text, 'utf8');
      else if (FILE_PART_TYPES.has(part.type as string)) files += 1;
      else bytes += bytesOf(part);
    }
  }
  bytes += bytesOf(params.tools) + (params.responseFormat?.type === 'json' ? bytesOf(params.responseFormat) : 0);
  return Math.ceil(bytes / BYTES_PER_TOKEN) + files * FILE_PART_TOKENS;
}

export const callBounds: LanguageModelMiddleware = {
  transformParams: async ({ params }) => {
    // A signal that is already aborted never reaches the provider: the call is not noted as sent.
    if (!params.abortSignal?.aborted) noteModelRequest(estimateInputTokens(params));
    return params.maxOutputTokens === undefined ? { ...params, maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS } : params;
  },
};
