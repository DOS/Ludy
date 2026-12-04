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

export interface ZoomRtmsDoorbellOptions {
  clientId: string;
  clientSecret: string;
  resolveSinkToken: (stream: ZoomRtmsStreamRef) => Promise<string | null> | string | null;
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
      const sinkToken = await options.resolveSinkToken({ meetingUuid: notice.uuid, streamId: notice.streamId });
      if (sinkToken === null) return;
      const grant = mintStreamGrant({
        serverUrls: wsUrls,
        meetingUuid: notice.uuid,
        streamId: notice.streamId,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        sinkToken,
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
