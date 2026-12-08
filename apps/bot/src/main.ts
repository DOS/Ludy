// SPDX-License-Identifier: AGPL-3.0-only
// crove-bot's entry (L4b-4, #6082, ADR-0052): reads one grant from standard input, exchanges its grant token for a session bearer token with the kernel, runs one stream and exits. It listens on no port and has no health
// endpoint: its only input is the grant, and the process ends with the stream (the worker that started it reads the exit code). Nothing of the grant, an address, a token or an id is printed; only a fixed word.
//
// Exit codes: 0 the stream ended or ran its length; 10 the grant was refused by the sink (spent, revoked or the meeting closed); 11 the stream was lost; 12 the handshake or an address was refused; 13 the sink failed or
// could not keep up; 14 the kernel called a piece malformed (HTTP 400); 64 the grant or configuration is not valid (malformed, expired, an address that is not allowed, or invalid BOT_KERNEL_URL); 78 BOT_KERNEL_URL is not configured.
import { AllowlistError, GrantError, KernelUrlError, MAX_GRANT_BYTES, parseAllowedHosts, parseGrant, parseKernelUrl, type BotGrant } from './grant.ts';
import { runSession, type EndReason } from './session.ts';
import { realSocket } from './socket.ts';
import { addressIsPublic } from './egress.ts';
import { createHttpSink, exchangeGrant } from './sink.ts';

const EXIT: Record<EndReason, number> = {
  STREAM_ENDED: 0,
  MAX_DURATION: 0,
  ABORTED: 0,
  GRANT_EXPIRED: 0,
  GRANT_REFUSED: 10,
  STREAM_LOST: 11,
  HANDSHAKE_REFUSED: 12,
  BAD_SERVER_URL: 12,
  BACKPRESSURE: 13,
  MESSAGE_TOO_LARGE: 13,
  SINK_FAILED: 13,
  CHUNK_REJECTED: 14,
};

// The worker that starts the bot writes the grant and closes standard input at once; a bot that is not given one in this time stops, so it cannot wait for ever before any other bound applies.
const GRANT_READ_MS = 10_000;

async function readGrant(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const part = chunk as Buffer;
    size += part.byteLength;
    // A larger input is not a grant: stop reading it.
    if (size > MAX_GRANT_BYTES) return '';
    chunks.push(part);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main(): Promise<number> {
  let allowed: readonly string[];
  try {
    allowed = parseAllowedHosts(process.env.BOT_ALLOWED_HOSTS);
  } catch (error) {
    console.error(error instanceof AllowlistError ? error.message : 'ALLOWLIST_INVALID');
    return 64;
  }
  let kernelUrl: URL | null;
  try {
    kernelUrl = parseKernelUrl(process.env.BOT_KERNEL_URL);
  } catch (error) {
    console.error(error instanceof KernelUrlError ? error.code : 'KERNEL_URL_INVALID');
    return 64;
  }
  let grant: BotGrant;
  try {
    grant = parseGrant(await Promise.race([readGrant(), new Promise<string>((resolve) => setTimeout(() => resolve(''), GRANT_READ_MS))]), Date.now(), allowed);
  } catch (error) {
    console.error(error instanceof GrantError ? error.code : 'GRANT_MALFORMED');
    return 64;
  }
  if (kernelUrl === null) {
    console.error('SINK_NOT_WIRED');
    return 78;
  }
  if (!grant.meetingId) {
    console.error('GRANT_MALFORMED');
    return 64;
  }
  const exchanged = await exchangeGrant(grant, kernelUrl);
  if (!exchanged.ok) {
    console.error(exchanged.reason);
    return EXIT[exchanged.reason];
  }
  const sink = createHttpSink({ kernelUrl, token: exchanged.token });
  const abort = new AbortController();
  process.once('SIGTERM', () => abort.abort());
  const result = await runSession(grant, { connect: (address) => realSocket(address), sink, allowedHosts: allowed, checkAddress: (address) => addressIsPublic(address), signal: abort.signal, log: (event, value) => console.error(value === undefined ? event : `${event} ${value}`) });
  console.error(`ended ${result.reason}`);
  return EXIT[result.reason];
}

// Exits explicitly: a hung sink request or a timer must not keep a finished bot alive.
process.exit(await main());
