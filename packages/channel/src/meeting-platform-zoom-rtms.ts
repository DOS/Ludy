// SPDX-License-Identifier: AGPL-3.0-only
// The REST call that starts or stops Zoom's real-time media stream (RTMS) of a live meeting for the app (ADR-0052 L4b, issue #6084, the code part). Written from Zoom's own documentation and tested
// only against a stub transport: nothing here has ever called a real Zoom host, and the body of the request below is the one the documentation describes as the REST start. Re-check it on the first live run (the runbook
// docs/runbooks/meetings-zoom-bot.md lists it as such).
//
//   PATCH https://api.zoom.us/v2/live_meetings/{meetingId}/rtms_app/status      scope meeting:update:participant_rtms_app_status
//
// - It is a client and nothing else: it holds no credential, opens no connection of the database, and decides nothing. A worker job that opened the member's sealed Zoom token (ADR-0025) hands the token in, and
//   the call goes through the same host allowlist as the other Zoom adapters (api.zoom.us only, https, no redirect followed).
// - The meeting is named by its numeric meeting number (nine to eleven digits) read from the join address; anything else is refused before a request is made. The meeting number is never put in an error, a
//   message or a log line, and neither is the token: an error is a short code of the kind the recording import uses (MeetingPlatformError).
// - Zoom answers 200, 202 or 204 when it took the request. That is not the stream: the stream is announced by the meeting.rtms_started webhook, and the host may still have to allow the app (ADR-0052 section 1).
import { MeetingPlatformError } from './meeting-platform.ts';
import { allowlistedFetch, type Fetch } from './oauth.ts';

export const ZOOM_RTMS_API_HOST = 'api.zoom.us';
export const ZOOM_RTMS_SCOPE = 'meeting:update:participant_rtms_app_status';
// The meeting number of a Zoom call: nine to eleven digits (the same rule as the capture contract).
const ZOOM_MEETING_NUMBER = /^\d{9,11}$/;

export type ZoomRtmsAction = 'start' | 'stop';

export interface ZoomRtmsRequest {
  // The member's own Zoom access token, opened by the job that makes the call.
  accessToken: string;
  // The numeric meeting number of the live meeting.
  meetingNumber: string;
  action: ZoomRtmsAction;
  // The client id of the General app that has RTMS (the operator's own, or Ludy Cloud's).
  clientId: string;
}

export interface ZoomRtmsOptions {
  // Tests: the transport. Every call goes through the host allowlist whatever this is.
  fetch?: Fetch | undefined;
  timeoutMs?: number | undefined;
}

// What a job needs from the client, so a test or another transport can stand in for Zoom.
export interface ZoomRtmsPort {
  setStatus(request: ZoomRtmsRequest): Promise<void>;
}

// The short code for a Zoom status. 401 is the token (the job expires the connection), 429 and 5xx a platform that is busy or down, any other status a refusal (the meeting is not live, the app is not
// allowed to stream it, the scope is missing): nothing to retry.
function statusError(status: number): MeetingPlatformError {
  if (status === 401) return new MeetingPlatformError('connection_expired');
  if (status === 429 || status >= 500) return new MeetingPlatformError('platform_unavailable');
  return new MeetingPlatformError('platform_refused');
}

export class ZoomRtmsClient implements ZoomRtmsPort {
  private readonly http: Fetch;

  constructor(options: ZoomRtmsOptions = {}) {
    this.http = allowlistedFetch([ZOOM_RTMS_API_HOST], options.fetch, options.timeoutMs);
  }

  async setStatus(request: ZoomRtmsRequest): Promise<void> {
    if (!ZOOM_MEETING_NUMBER.test(request.meetingNumber) || request.accessToken === '' || request.clientId === '') throw new MeetingPlatformError('platform_refused');
    let response: Response;
    try {
      response = await this.http(`https://${ZOOM_RTMS_API_HOST}/v2/live_meetings/${request.meetingNumber}/rtms_app/status`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${request.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action: request.action, settings: { client_id: request.clientId } }),
      });
    } catch {
      // A network failure, a timeout or a host the allowlist refused: nothing of the cause is kept, it could carry the address.
      throw new MeetingPlatformError('platform_unavailable');
    }
    if (response.status !== 200 && response.status !== 202 && response.status !== 204) throw statusError(response.status);
  }
}
