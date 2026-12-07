// SPDX-License-Identifier: AGPL-3.0-only
// The Zoom RTMS doorbell-to-grant wiring (L4b-3b, issue #6152, ADR-0052): turns a verified RTMS webhook notice into a signed bot stream grant, or forwards stream-end events.
//   - On `*.rtms_started`, drops only `srt://` entries via `selectRtmsWsUrls`, then verifies every remaining address via `checkRtmsServerUrls` before resolving a sink token or minting a grant.
//   - Missing ids/credentials, empty lists, or non-Zoom/non-wss addresses fail closed with `StreamGrantError` (short code only: zero URLs, tokens, secrets, or ids in errors or logs).
//   - On `*.rtms_stopped`, `*.rtms_interrupted`, or `rtms.concurrency_limited`, notifies `onStreamEnded` with the event and ids.
import { MAX_STREAM_GRANT_SECONDS, StreamGrantError, checkRtmsServerUrls, mintStreamGrant, selectRtmsWsUrls } from './zoom-rtms-grant.ts';
import type { ZoomRtmsNotice } from './zoom-webhook.ts';

export interface ZoomRtmsStreamRef {
  meetingUuid: string;
  streamId: string;
}

export interface ZoomRtmsStreamEndedEvent {
  event: string;
  meetingUuid: string;
  streamId: string;
}

// What a stream is recorded into: the Ludy meeting and the one-time token of its bot session (#7099).
export interface ZoomRtmsSink {
  meetingId: string;
  sinkToken: string;
}

export interface ZoomRtmsDoorbellOptions {
  clientId: string;
  clientSecret: string;
  // Finds the bot session the stream belongs to, or null for a stream that is not one of ours. Whoever wires it (#6152) must take the meeting and the token from the bot session that meetings.bot.start made,
  // never from the webhook body (a Zoom account is not mapped to an org; a wrong mapping would put one org's audio into another org's meeting). The session keeps only a hash of its one-time grant, so the
  // wiring has to carry the grant itself from the start. It must also make the doorbell idempotent per (meetingUuid, streamId) across restarts and kernels (the replay cache of the webhook is per process),
  // and refuse an empty streamId (this doorbell does).
  resolveSinkToken: (stream: ZoomRtmsStreamRef) => Promise<ZoomRtmsSink | null> | ZoomRtmsSink | null;
  onGrant: (grant: string) => Promise<void> | void;
  onStreamEnded?: ((ended: ZoomRtmsStreamEndedEvent) => Promise<void> | void) | undefined;
  now?: (() => number) | undefined;
  maxSeconds?: number | undefined;
}

const isStreamEndedEvent = (event: string): boolean =>
  event.endsWith('.rtms_stopped') || event.endsWith('.rtms_interrupted') || event === 'rtms.concurrency_limited';

export function createZoomRtmsDoorbell(options: ZoomRtmsDoorbellOptions): (notice: ZoomRtmsNotice) => Promise<void> {
  const now = options.now ?? Date.now;
  const maxSeconds = options.maxSeconds ?? MAX_STREAM_GRANT_SECONDS;

  return async (notice: ZoomRtmsNotice): Promise<void> => {
    if (notice.event.endsWith('.rtms_started')) {
      if (notice.uuid === '' || notice.streamId === '' || options.clientId === '') {
        throw new StreamGrantError('RTMS_FIELD_INVALID');
      }
      if (options.clientSecret === '') {
        throw new StreamGrantError('RTMS_SECRET_MISSING');
      }
      const wsUrls = selectRtmsWsUrls(notice.serverUrls);
      checkRtmsServerUrls(wsUrls);
      const sink = await options.resolveSinkToken({ meetingUuid: notice.uuid, streamId: notice.streamId });
      if (sink === null) return;
      const grant = mintStreamGrant({
        serverUrls: wsUrls,
        meetingUuid: notice.uuid,
        streamId: notice.streamId,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        sinkToken: sink.sinkToken,
        meetingId: sink.meetingId,
        nowMs: now(),
        maxSeconds,
      });
      await options.onGrant(grant);
      return;
    }

    if (isStreamEndedEvent(notice.event)) {
      await options.onStreamEnded?.({
        event: notice.event,
        meetingUuid: notice.uuid,
        streamId: notice.streamId,
      });
    }
  };
}
