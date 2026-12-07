// SPDX-License-Identifier: AGPL-3.0-only
// The Zoom RTMS doorbell (L4b, issue #6152, #7112, ADR-0052): turns a verified RTMS webhook notice into a call to the bot session's own definers, or forwards stream-end events.
//   - On `*.rtms_started`, drops only `srt://` entries via `selectRtmsWsUrls`, then verifies every remaining address via `checkRtmsServerUrls` before anything is called. A missing meeting uuid, stream id or operator
//     id, an empty list, or a non-Zoom or non-wss address fails closed with `StreamGrantError` (short code only: zero URLs, tokens, secrets, or ids in errors or logs). Then `onStarted` is called with what the
//     notice says: it is a key into Ludy's own state (the wiring binds it to the ONE waiting bot session that Ludy asked Zoom to stream for that operator, in zoom-rtms-bot.ts), never an org, a meeting or a token.
//   - No grant is made here: the kernel makes a fresh one when an agent asks to launch the stream (a later slice), so the Zoom client secret is not needed here and no raw grant exists before that.
//   - On `*.rtms_stopped`, `*.rtms_interrupted`, or `rtms.concurrency_limited`, notifies `onStreamEnded` with the event and ids.
import { StreamGrantError, checkRtmsServerUrls, selectRtmsWsUrls } from './zoom-rtms-grant.ts';
import type { ZoomRtmsNotice } from './zoom-webhook.ts';

// What a started stream says of itself. Every field is a key into Ludy's own state or data for the handshake; none is trusted as an org, a meeting or a credential.
export interface ZoomRtmsStarted {
  // The Zoom user who started the stream (matched with the recorder's own Zoom connection).
  operatorId: string;
  meetingUuid: string;
  streamId: string;
  // Every address of the notice, already checked against the fixed Zoom host list (`srt://` entries dropped).
  serverUrls: string[];
  // Zoom's event time, in milliseconds as text.
  eventTs: string;
}

export interface ZoomRtmsStreamEndedEvent {
  event: string;
  meetingUuid: string;
  streamId: string;
}

export interface ZoomRtmsDoorbellOptions {
  // Binds the notice to the bot session it belongs to, or to nothing (zoom-rtms-bot.ts). It must be idempotent per (meetingUuid, streamId) across restarts and kernels, which the definer guarantees (a
  // unique stream key), because the replay cache of the webhook is per process.
  onStarted: (started: ZoomRtmsStarted) => Promise<void> | void;
  onStreamEnded?: ((ended: ZoomRtmsStreamEndedEvent) => Promise<void> | void) | undefined;
}

const isStreamEndedEvent = (event: string): boolean =>
  event.endsWith('.rtms_stopped') || event.endsWith('.rtms_interrupted') || event === 'rtms.concurrency_limited';

export function createZoomRtmsDoorbell(options: ZoomRtmsDoorbellOptions): (notice: ZoomRtmsNotice) => Promise<void> {
  return async (notice: ZoomRtmsNotice): Promise<void> => {
    if (notice.event.endsWith('.rtms_started')) {
      // No operator id is a notice that cannot be matched: loud (one fixed log line from the route), so the first live run shows at once that Zoom does not send it.
      if (notice.uuid === '' || notice.streamId === '' || notice.operatorId === '') {
        throw new StreamGrantError('RTMS_FIELD_INVALID');
      }
      const wsUrls = selectRtmsWsUrls(notice.serverUrls);
      checkRtmsServerUrls(wsUrls);
      await options.onStarted({ operatorId: notice.operatorId, meetingUuid: notice.uuid, streamId: notice.streamId, serverUrls: wsUrls, eventTs: notice.eventTs });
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
