import '../zod-jitless.ts';
import { createLudyClient, type LudyClient } from '@ludy/client';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import type { RecordingStopReason } from '@ludy/meeting-recorder';
import { computeUploadProgress, isMeetingUploadAborted, mediaUploadQuery, needsAudioExtraction, type MeetingUploadOptions } from './meeting-upload.ts';
import { DIRECT_UPLOAD_MAX_BYTES, ENEX_MAX_FILE_BYTES, HR_CV_MAX_BYTES, MAX_IMPORT_BYTES, MAX_MEETING_AUDIO_BYTES, MAX_MEETING_VIDEO_BYTES, MAX_UPLOAD_BYTES, NOTE_ATTACHMENT_MAX_BYTES, TODOIST_CSV_MAX_BYTES, TRANSCRIPT_EXTRACT_MAX_BYTES, type EmailPreviewTicketInput, type EnexImportResult, type HrCvExtractDraft, type HrCvExtractResponse, type NoteAttachment, type TodoistImportResult, type TranscriptExtractReady, type TranscriptExtractResponse, type UploadPurpose } from '@ludy/kernel-contract';
import { isSocialVideoFile, isUploadAborted, resolveSocialVideoMaxBytes, resolveSocialVideoMaxMb, type UploadFilesOptions } from './social-upload.ts';
import { activeLocale, translator } from '../i18n/runtime.ts';
import { apiUrl, serverOrigin } from './api-base.ts';
import { postAttachmentFile } from './attachments.ts';
import { isAllowedEmailPreviewOriginUrl } from './email-preview-url.ts';
import { accessToken, afterMfaRefusal, auth, getConfig, secondFactorStillOwed } from './auth.ts';
import {
  ApiError,
  ClientError,
  apiErrorFromResponse,
  describeError,
  isAccountNotAllowed,
  isMfaRequired,
  isModuleOff,
  isOrgAccessRevoked,
  isServerRefusal,
  isStepUpRequired,
  isUnauthenticated,
  retryWhileBusy,
} from './errors.ts';
import { apiFetch, getCurrentOrg, orgHeaders, setCurrentOrg } from './http-fetch.ts';
import { clearCustomerPortalLinks } from './customer-portal-session.ts';
import { isNetworkFailure } from './network-error.ts';
import { createSessionErrorHandler, rememberOrgLeft, requestHeaders, takeOrgLeft } from './org-access.ts';
import {
  applyPersistedQueryDefaults,
  cancelPendingHydration,
  resolveKnownOrgId,
  revokeOrgAccessConfirmation,
  wipeQueryCache,
} from './query-cache-idb.ts';

export { apiFetch, getCurrentOrg, setCurrentOrg };

export const client: LudyClient = createLudyClient({ origin: serverOrigin(true), headers: () => orgHeaders() });
export const orpc = createTanstackQueryUtils(client);

// The same API without the org header, whatever page this is: the user's own sign-out revoke (issue #247).
export const orglessClient: LudyClient = createLudyClient({ origin: serverOrigin(true), headers: async () => requestHeaders(await accessToken(), null) });

// The API for one org named here rather than by the page: onboarding sets up the org it has just created (issue #324).
export function clientForOrg(slug: string): LudyClient {
  return createLudyClient({ origin: serverOrigin(true), headers: async () => requestHeaders(await accessToken(), slug) });
}

export { ClientError, isStepUpRequired, isUnauthenticated } from './errors.ts';

function sessionStore(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

// The MFA_REQUIRED answer being checked, so a burst of refused requests asks once.
let checkingMfa: Promise<void> | null = null;
// One-shot latches so a burst of 401 or org-revoked responses triggers a single wipe and teardown (#13280).
let signingOut: Promise<void> | null = null;
let leavingOrg = false;
// When the queries refused with MFA_REQUIRED were last sent again (#1912).
const lastMfaRetry = { at: -Infinity };

// A stale or revoked session signs the user out locally; main.tsx then routes to /login. A session revoked in this
// org only leaves the org: the start page then lists only the orgs this session can enter (issue #247). A session that
// still owes its second factor goes to the challenge instead (issue #32).
const onError = createSessionErrorHandler({
  currentOrg: getCurrentOrg,
  leaveOrg: (slug) => {
    if (leavingOrg) return;
    leavingOrg = true;
    const me = queryClient.getQueryData<{ orgs: Array<{ orgId?: string; slug: string; name: string }> }>(orpc.me.get.queryKey());
    const revokedOrg = me?.orgs.find((o) => o.slug === slug);
    const revokedOrgId = revokedOrg?.orgId ?? resolveKnownOrgId(queryClient, slug) ?? undefined;
    revokeOrgAccessConfirmation(queryClient, slug);
    if (revokedOrgId) {
      revokeOrgAccessConfirmation(queryClient, revokedOrgId);
    }
    cancelPendingHydration();
    rememberOrgLeft(sessionStore(), { name: revokedOrg?.name ?? slug });
    clearCustomerPortalLinks();
    setCurrentOrg(null);
    // Wipe IndexedDB and notify other tabs without clearing in-memory QueryClient inside QueryCache.onError
    // so mounted observers cannot refetch before navigation completes (#13280).
    let navigated = false;
    const goHome = () => {
      if (navigated) return;
      navigated = true;
      setTimeout(() => {
        leavingOrg = false;
      }, 5_000);
      window.location.assign('/');
    };
    const fallbackTimer = setTimeout(goHome, 150);
    void wipeQueryCache({
      reason: 'org_revoked',
      ...(revokedOrgId ? { orgId: revokedOrgId } : {}),
    }).finally(() => {
      clearTimeout(fallbackTimer);
      goHome();
    });
  },
  signOut: () => {
    if (signingOut) return;
    // Wipe IndexedDB only (omit queryClient): clearing in-memory QueryClient inside QueryCache.onError
    // destroys the failed query synchronously, causing mounted observers (e.g. me.get) to refetch in a
    // 401 loop until local sign-out settles. In-memory cleanup runs in SIGNED_OUT once the token is gone (#13280).
    signingOut = Promise.allSettled([
      wipeQueryCache({ reason: 'session_expired' }),
      auth().signOut({ scope: 'local' }),
    ])
      .then(() => undefined)
      .finally(() => {
        signingOut = null;
      });
  },
  openMfa: () => {
    if (window.location.pathname === '/mfa' || checkingMfa) return;
    // A request sent just before this tab verified a second factor is refused too (#1611): loading /mfa then would drop
    // the screen and the work under way on it (a step-up's approval and its toast). A failed answer opens /mfa. When
    // nothing is owed, the queries refused this way load again with the verified session (#1912).
    checkingMfa = afterMfaRefusal({
      stillOwed: () => secondFactorStillOwed(),
      openChallenge: () => window.location.assign('/mfa'),
      retryRefused: () => void queryClient.invalidateQueries({ predicate: (query) => isMfaRequired(query.state.error) }),
      lastRetry: lastMfaRetry,
    }).finally(() => {
      checkingMfa = null;
    });
  },
});

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError }),
  mutationCache: new MutationCache({ onError }),
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: true,
      retry: (count, error) => !isUnauthenticated(error) && !isMfaRequired(error) && !isOrgAccessRevoked(error) && !isAccountNotAllowed(error) && count < 1,
    },
  },
});

applyPersistedQueryDefaults(queryClient);

// An error in words, in the active locale. Call it while rendering, never when the error is caught, so the text
// follows a language switch (the components that show it re-render through I18nProvider).
export function errorMessage(error: unknown): string {
  return describeError(error, translator(), activeLocale());
}

// Authenticated fetch for non-RPC endpoints (files, export). A refusal throws ApiError with the kernel's code and
// the HTTP status, like the RPC path, so MFA_REQUIRED and a dead session are recognised here too.
export function takeOrgLeftNotice() {
  return takeOrgLeft(sessionStore());
}

// A one-time ticket for the invalidation stream of `slug` (issue #69): EventSource cannot send the Authorization
// header, so the stream opens with this ticket, valid for seconds and bound to this session and org.
export async function fetchStreamTicket(slug: string): Promise<string> {
  const response = await fetch(apiUrl('/api/stream/tickets'), { method: 'POST', headers: requestHeaders(await accessToken(), slug) });
  if (!response.ok) throw await apiErrorFromResponse(response);
  return ((await response.json()) as { ticket: string }).ticket;
}

// A ticket for the video of a meeting (#2703): a <video> cannot send the Authorization header, so it streams
// /api/meetings/:id/video/stream with this ticket (at most ten minutes, bound to this session and the meeting).
export async function fetchVideoTicket(meetingId: string): Promise<{ ticket: string; expiresInSeconds: number }> {
  const response = await apiFetch(`/api/meetings/${encodeURIComponent(meetingId)}/video/ticket`, { method: 'POST' });
  return (await response.json()) as { ticket: string; expiresInSeconds: number };
}

export function isTrustedEmailPreviewUrl(rawUrl: string): boolean {
  const pageOrigin = typeof window !== 'undefined' ? window.location.origin : 'https://ludy.local';
  const resolvedServerOrigin = typeof window !== 'undefined' ? serverOrigin(true) : pageOrigin;
  const canonicalOrigin = typeof window !== 'undefined' ? serverOrigin() : pageOrigin;
  return isAllowedEmailPreviewOriginUrl(rawUrl, {
    userContentUrl: getConfig().userContentUrl,
    serverOrigin: resolvedServerOrigin,
    pageOrigin,
    extraAllowedOrigins: [canonicalOrigin],
  });
}

export function isTrustedMailPreviewUrl(rawUrl: string): boolean {
  const pageOrigin = typeof window !== 'undefined' ? window.location.origin : 'https://ludy.local';
  const resolvedServerOrigin = typeof window !== 'undefined' ? serverOrigin(true) : pageOrigin;
  const canonicalOrigin = typeof window !== 'undefined' ? serverOrigin() : pageOrigin;
  return isAllowedEmailPreviewOriginUrl(rawUrl, {
    userContentUrl: getConfig().userContentUrl,
    serverOrigin: resolvedServerOrigin,
    pageOrigin,
    extraAllowedOrigins: [canonicalOrigin],
    allowedPathname: '/api/mail/message-preview',
  });
}

export async function fetchEmailPreviewTicket(target: EmailPreviewTicketInput): Promise<{ previewUrl: string; expiresInSeconds: number }> {
  const response = await apiFetch('/api/email/preview/ticket', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(target),
  });
  const data = (await response.json()) as { previewUrl: string; expiresInSeconds: number };
  if (typeof data?.previewUrl !== 'string' || !isTrustedEmailPreviewUrl(data.previewUrl)) {
    throw new ClientError('email.templates.previewError', (t) => t('email.templates.previewError'));
  }
  return data;
}

// A stored file's bytes. With presigned transfers the kernel hands out a short-lived URL for the exact version it
// recorded (after the same authorization), fetched without Ludy's headers; otherwise the kernel streams it.
export async function fetchFile(fileId: string): Promise<Blob> {
  if (getConfig().uploads === 'presigned') {
    const { url } = (await (await apiFetch(`/api/files/${fileId}?link=1`)).json()) as { url: string | null };
    if (url) {
      const response = await fetch(url, { credentials: 'omit' }).catch(() => null);
      if (!response?.ok) throw new ClientError('inbox.storageDownloadFailed', (t) => t('inbox.storageDownloadFailed'));
      return response.blob();
    }
  }
  return (await apiFetch(`/api/files/${fileId}`)).blob();
}

// The picture of an account waiting to be picked after an OAuth grant (#12694), from Ludy's own address.
export async function fetchOAuthSelectionAvatar(slug: string, selectionId: string, externalAccountId: string): Promise<Blob> {
  const path = `/api/channels/oauth-selections/${encodeURIComponent(selectionId)}/accounts/${encodeURIComponent(externalAccountId)}/avatar`;
  return (await apiFetch(path, { orgSlug: slug })).blob();
}

// First-party user profile avatar helpers (#13783): authenticated upload (EXIF stripped server-side),
// self-only removal, and org-scoped verified raster read.
export async function uploadMyAvatar(
  orgSlug: string,
  file: File,
): Promise<{ userId: string; avatarFileId: string }> {
  const form = new FormData();
  form.append('file', file);
  const response = await apiFetch('/api/me/avatar', { method: 'POST', body: form, orgSlug });
  return (await response.json()) as { userId: string; avatarFileId: string };
}

export async function deleteMyAvatar(orgSlug: string): Promise<{ userId: string; avatarFileId: null }> {
  const response = await apiFetch('/api/me/avatar', { method: 'DELETE', orgSlug });
  return (await response.json()) as { userId: string; avatarFileId: null };
}

export async function fetchMemberAvatar(orgSlug: string, userId: string): Promise<Blob> {
  const path = `/api/org/members/${encodeURIComponent(userId)}/avatar`;
  return (await apiFetch(path, { orgSlug })).blob();
}

// A customer's attachment of a conversation message (#2357, #9833): the kernel streams it after the same authorization as the
// thread (a member who may not read the thread gets a 404). Documents always download as attachments; images/audio/video are
// shown from object URLs with strict sandbox CSP and never rendered as HTML.
export async function fetchConversationImage(
  attachmentId: string,
  options: { download?: boolean } = {},
): Promise<Blob> {
  const query = options.download ? '?download=1' : '';
  return (await apiFetch(`/api/conversations/attachments/${encodeURIComponent(attachmentId)}${query}`)).blob();
}

// Staged outbound Inbox reply attachment upload/delete (#13812): strictly validated server-side
// by magic bytes, per-channel media capability/size caps, and member conversation write access.
export async function uploadConversationOutboundAttachment(
  conversationId: string,
  file: File,
): Promise<{
  id: string;
  mediaKind: 'image' | 'file' | 'video';
  contentType: string;
  fileName: string | null;
  sizeBytes: number;
  width: number | null;
  height: number | null;
}> {
  const form = new FormData();
  form.append('file', file, file.name || 'attachment');
  const response = await retryWhileBusy(() =>
    apiFetch(
      `/api/conversations/${encodeURIComponent(conversationId)}/outbound-attachments`,
      { method: 'POST', body: form },
    ),
  );
  return (await response.json()) as {
    id: string;
    mediaKind: 'image' | 'file' | 'video';
    contentType: string;
    fileName: string | null;
    sizeBytes: number;
    width: number | null;
    height: number | null;
  };
}

export async function deleteConversationOutboundAttachment(
  conversationId: string,
  attachmentId: string,
): Promise<{ deleted: boolean }> {
  const response = await apiFetch(
    `/api/conversations/${encodeURIComponent(conversationId)}/outbound-attachments/${encodeURIComponent(attachmentId)}`,
    { method: 'DELETE' },
  );
  return (await response.json()) as { deleted: boolean };
}

export async function uploadNoteAttachment(
  noteId: string,
  file: File,
  orgSlug?: string | null,
): Promise<NoteAttachment> {
  return postAttachmentFile<NoteAttachment>(
    `/api/notes/${encodeURIComponent(noteId)}/attachments`,
    file,
    NOTE_ATTACHMENT_MAX_BYTES,
    orgSlug,
    () => new ClientError('notes.attachments.emptyFile', (t) => t('notes.attachments.emptyFile')),
    () =>
      new ClientError('notes.attachments.fileTooLarge', (t) =>
        t('notes.attachments.fileTooLarge', { name: file.name || 'dinh-kem' }),
      ),
  );
}

export async function fetchNoteAttachmentBlob(
  attachmentId: string,
  orgSlug?: string | null,
): Promise<Blob> {
  const response = await apiFetch(`/api/notes/attachments/${encodeURIComponent(attachmentId)}`, orgSlug === undefined ? {} : { orgSlug });
  return response.blob();
}

export async function importEvernoteEnex(
  file: File,
  options: { targetNotebookId?: string | null; ignoreFileNotebooks?: boolean; skipDuplicates?: boolean } = {},
  orgSlug?: string | null,
): Promise<EnexImportResult> {
  if (file.size === 0) throw new ClientError('notes.import.invalidSizeEmpty', (t) => t('notes.import.invalidSizeEmpty'));
  if (file.size > ENEX_MAX_FILE_BYTES) throw new ClientError('notes.import.invalidSizeLimit', (t) => t('notes.import.invalidSizeLimit'));
  const form = new FormData();
  form.append('file', file);
  if (options.targetNotebookId) form.append('targetNotebookId', options.targetNotebookId);
  if (options.ignoreFileNotebooks) form.append('ignoreFileNotebooks', 'true');
  if (options.skipDuplicates) form.append('skipDuplicates', 'true');
  const response = await retryWhileBusy(() =>
    apiFetch('/api/notes/import/enex', {
      method: 'POST',
      body: form,
      ...(orgSlug === undefined ? {} : { orgSlug }),
    }),
  );
  return (await response.json()) as EnexImportResult;
}

export async function importTodoistCsv(
  file: File,
  options: { targetListId?: string | null; useInboxWhenNoList?: boolean; timeZone?: string; skipDuplicates?: boolean } = {},
  orgSlug?: string | null,
): Promise<TodoistImportResult> {
  if (file.size === 0) throw new ClientError('myWork.import.invalidSizeEmpty', (t) => t('myWork.import.invalidSizeEmpty'));
  if (file.size > TODOIST_CSV_MAX_BYTES) throw new ClientError('myWork.import.invalidSizeLimit', (t) => t('myWork.import.invalidSizeLimit'));
  const form = new FormData();
  form.append('file', file);
  if (options.targetListId) form.append('targetListId', options.targetListId);
  if (options.useInboxWhenNoList) form.append('useInboxWhenNoList', 'true');
  if (options.timeZone) form.append('timeZone', options.timeZone);
  if (options.skipDuplicates) form.append('skipDuplicates', 'true');
  const response = await retryWhileBusy(() =>
    apiFetch('/api/notes/import/todoist', {
      method: 'POST',
      body: form,
      ...(orgSlug === undefined ? {} : { orgSlug }),
    }),
  );
  return (await response.json()) as TodoistImportResult;
}

type Uploaded = { fileId: string; duplicate: boolean };

// A Social upload may be a video of up to SOCIAL_VIDEO_MAX_BYTES (default 500 MB, #414); the server checks each type's own limit.
// An import spreadsheet (#465) is at most 10 MB. Meeting audio up to 300 MB, video up to 2 GB (#2576).
const socialMaxBytes = () => resolveSocialVideoMaxBytes(getConfig().socialVideoMaxBytes);
const maxBytesFor = (purpose: UploadPurpose) =>
  purpose === 'social'
    ? socialMaxBytes()
    : purpose === 'import'
      ? MAX_IMPORT_BYTES
      : purpose === 'meeting_audio'
        ? MAX_MEETING_AUDIO_BYTES
        : purpose === 'meeting_video'
          ? MAX_MEETING_VIDEO_BYTES
          : MAX_UPLOAD_BYTES;
const tooLarge = (file: File, purpose: UploadPurpose) =>
  purpose === 'meeting_audio' || purpose === 'meeting_video'
    ? new ClientError('FILE_TOO_LARGE', (t) => t('kernelErrors.codes.FILE_TOO_LARGE'))
    : purpose === 'social'
      ? new ClientError('inbox.socialFileTooLarge', (t) => t('inbox.socialFileTooLarge', { name: file.name, max: String(resolveSocialVideoMaxMb(getConfig().socialVideoMaxBytes)) }))
      : new ClientError('inbox.fileTooLarge', (t) => t('inbox.fileTooLarge', { name: file.name }));

function abortError(): DOMException {
  return new DOMException('Upload aborted', 'AbortError');
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Sends an upload body with real byte-level progress and instant cancellation via XMLHttpRequest (#414).
// Falls back to fetch() in environments without XMLHttpRequest (for example Node unit tests).
async function sendWithProgress(input: {
  url: string;
  body: XMLHttpRequestBodyInit;
  headers?: Record<string, string>;
  credentials: 'omit' | 'same-origin';
  onProgress?: ((loaded: number, total: number) => void) | undefined;
  signal?: AbortSignal | undefined;
  expectJson?: boolean;
}): Promise<{ ok: boolean; status: number; json: unknown; response: Response | null }> {
  if (input.signal?.aborted) throw abortError();
  if (typeof XMLHttpRequest === 'undefined') {
    const response = await fetch(input.url, {
      method: 'POST',
      body: input.body as BodyInit,
      ...(input.headers ? { headers: input.headers } : {}),
      credentials: input.credentials,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const json = input.expectJson ? await response.clone().json().catch(() => null) : null;
    return { ok: response.ok, status: response.status, json, response };
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    const cleanup = () => {
      input.signal?.removeEventListener('abort', onAbort);
    };
    xhr.open('POST', input.url);
    xhr.withCredentials = false;
    if (input.headers) {
      for (const [k, v] of Object.entries(input.headers)) xhr.setRequestHeader(k, v);
    }
    if (input.onProgress && xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          input.onProgress?.(event.loaded, event.total);
        }
      };
    }
    xhr.onload = () => {
      cleanup();
      const status = xhr.status;
      const ok = status >= 200 && status < 300;
      let json: unknown = null;
      if (input.expectJson || !ok) {
        try {
          json = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch {
          json = null;
        }
      }
      const headers = new Headers();
      const contentType = xhr.getResponseHeader('content-type');
      if (contentType) headers.set('content-type', contentType);
      const retryAfter = xhr.getResponseHeader('retry-after');
      if (retryAfter) headers.set('retry-after', retryAfter);
      const requestId = xhr.getResponseHeader('x-request-id');
      if (requestId) headers.set('x-request-id', requestId);
      const responseStatus = status || 500;
      // 204/205/304 are null-body statuses (S3 presigned POST returns 204): passing "" throws TypeError in Response().
      const isNullBody = responseStatus === 204 || responseStatus === 205 || responseStatus === 304;
      const response = new Response(isNullBody ? null : xhr.responseText, { status: responseStatus, headers });
      resolve({ ok, status, json, response });
    };
    xhr.onerror = () => {
      cleanup();
      // Match standard fetch() browser text so isNetworkFailure() maps XHR drops to common.networkError.
      reject(new TypeError('Failed to fetch'));
    };
    xhr.onabort = () => {
      cleanup();
      reject(abortError());
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });
    xhr.send(input.body);
  });
}

// Staged upload for meeting audio or video (#2576): grants uploadId and sends bytes to bucket staging with real XHR progress and abort support.
export async function stageMediaUpload(
  file: File,
  purpose: 'meeting_audio' | 'meeting_video',
  options?: MeetingUploadOptions,
): Promise<string> {
  if (file.size > maxBytesFor(purpose)) throw tooLarge(file, purpose);
  const signal = options?.signal;
  if (signal?.aborted) throw abortError();
  const orgOpt = options?.orgSlug !== undefined ? { orgSlug: options.orgSlug } : {};
  const grant = (
    await (
      await apiFetch('/api/files/uploads', {
        ...orgOpt,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ purpose }),
        ...(signal ? { signal } : {}),
      })
    ).json()
  ) as {
    uploadId: string;
    url: string;
    fields: Record<string, string>;
  };
  const form = new FormData();
  for (const [name, value] of Object.entries(grant.fields)) form.append(name, value);
  form.append('file', file);
  let storedOk = false;
  try {
    const stored = await sendWithProgress({
      url: grant.url,
      body: form,
      credentials: 'omit',
      onProgress: options?.onProgress ? (loaded, total) => options.onProgress?.(computeUploadProgress(loaded, total)) : undefined,
      signal,
    });
    storedOk = stored.ok;
  } catch (error) {
    if (isUploadAborted(error) || isMeetingUploadAborted(error)) throw error;
    storedOk = false;
  }
  if (!storedOk) throw new ClientError('inbox.storageUploadFailed', (t) => t('inbox.storageUploadFailed', { name: file.name }));
  options?.onProgress?.(computeUploadProgress(file.size, file.size));
  return grant.uploadId;
}

// Encrypted media upload for meeting audio or video (#2576). Works on both STORAGE=s3 (staged upload) and STORAGE=local (direct raw body).
export async function uploadMeetingMedia(
  meetingId: string,
  kind: 'audio' | 'video',
  file: File,
  lengthSeconds?: number,
  // The recording stopped without the recorder's click (A1, #3159): the server keeps the code on the meeting.
  stopReason?: RecordingStopReason,
  options?: MeetingUploadOptions,
): Promise<{ fileId: string }> {
  // A video chosen as the audio (a local Zoom or Teams MP4) is sent with extract=audio: the server keeps only its audio and never stores the video (#3337).
  // It is sized and staged as a video, since that is what is transferred.
  const extractAudio = kind === 'audio' && needsAudioExtraction(file);
  const purpose = kind === 'audio' && !extractAudio ? 'meeting_audio' : 'meeting_video';
  if (file.size > maxBytesFor(purpose)) throw tooLarge(file, purpose);
  const signal = options?.signal;
  if (signal?.aborted) throw abortError();
  const orgOpt = options?.orgSlug !== undefined ? { orgSlug: options.orgSlug } : {};
  const resolvedOrg = options?.orgSlug === undefined ? getCurrentOrg() : options.orgSlug;
  const encodedMeetingId = encodeURIComponent(meetingId);
  options?.onProgress?.(computeUploadProgress(0, file.size));

  if (getConfig().uploads === 'presigned') {
    const uploadId = await stageMediaUpload(file, purpose, options);
    const response = await retryWhileBusy(
      () => {
        if (signal?.aborted) throw abortError();
        return apiFetch(`/api/meetings/${encodedMeetingId}/media${extractAudio ? `?${mediaUploadQuery({ kind, extractAudio })}` : ''}`, {
          ...orgOpt,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ uploadId, kind, ...(lengthSeconds !== undefined ? { lengthSeconds } : {}), ...(stopReason ? { stopReason } : {}) }),
          ...(signal ? { signal } : {}),
        });
      },
      undefined,
      (ms) => {
        options?.onProgress?.({ ...computeUploadProgress(file.size, file.size), retrying: true });
        return abortableSleep(ms, signal);
      },
    );
    return (await response.json()) as { fileId: string };
  }

  // The file itself as the request body (#2780): the server seals it as it arrives, so a large recording is never held whole
  // there (a multipart form is parsed whole). The kind and the length go in the query, because the body is only the file.
  const query = mediaUploadQuery({ kind, extractAudio, ...(lengthSeconds !== undefined ? { lengthSeconds } : {}), ...(stopReason ? { stopReason } : {}) });
  const contentType = /^(?:audio|video)\/[\w.+-]+$/.test(file.type) ? file.type : 'application/octet-stream';
  const result = await retryWhileBusy(
    async () => {
      if (signal?.aborted) throw abortError();
      const headers = await orgHeaders(resolvedOrg);
      headers['content-type'] = contentType;
      const out = await sendWithProgress({
        url: apiUrl(`/api/meetings/${encodedMeetingId}/media?${query}`),
        body: file,
        headers,
        credentials: 'same-origin',
        onProgress: options?.onProgress ? (loaded, total) => options.onProgress?.(computeUploadProgress(loaded, total)) : undefined,
        signal,
        expectJson: true,
      });
      if (!out.ok) {
        throw await apiErrorFromResponse(out.response ?? new Response(null, { status: out.status || 500 }));
      }
      const payload = out.json as { fileId?: unknown } | null;
      if (!payload || typeof payload !== 'object' || typeof payload.fileId !== 'string' || payload.fileId.length === 0) {
        throw new ClientError('common.error', (t) => t('common.error'));
      }
      return { fileId: payload.fileId };
    },
    undefined,
    (ms) => {
      options?.onProgress?.({ ...computeUploadProgress(file.size, file.size), retrying: true });
      return abortableSleep(ms, signal);
    },
  );
  options?.onProgress?.(computeUploadProgress(file.size, file.size));
  return result;
}

// Claims the audio Ludy's worker copied from a meeting platform (meetings integrations C1, #3173): the same media route an upload ends at, with the recording's id in place of an upload id
// and no bytes in the request. The server seals the staged file with the meeting key and records it; a row that is not staged, or is another member's, is refused there.
export async function claimImportedMedia(meetingId: string, recordingId: string): Promise<{ fileId: string }> {
  const response = await retryWhileBusy(() =>
    apiFetch(`/api/meetings/${encodeURIComponent(meetingId)}/media`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ importId: recordingId, kind: 'audio' }),
    }),
  );
  return (await response.json()) as { fileId: string };
}

// Claims the transcript Ludy's worker read from a meeting platform for a recording that has nothing else (C2, #3174): the server takes the staged lines, writes them as the recorder's draft (tainted, labelled
// with the platform) and ends the meeting. Like claimImportedMedia, a row that is not staged, or is another member's, is refused there.
export async function claimImportedTranscript(meetingId: string, recordingId: string): Promise<{ meetingId: string; stored: number }> {
  const response = await retryWhileBusy(() =>
    apiFetch(`/api/meetings/${encodeURIComponent(meetingId)}/transcript-import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ importId: recordingId }),
    }),
  );
  return (await response.json()) as { meetingId: string; stored: number };
}

// One piece of the audio of a live-notes meeting (ADR-0052 L4a, #3109): the raw bytes as the body, the seq and the length in
// the query. Not retried here (the live sender retries by the error's status, which an ApiError carries) and no busy wait: a
// failed piece may be dropped, the recording uploaded at the end is the one that counts.
export async function sendLiveChunk(input: { meetingId: string; seq: number; lengthSeconds: number; blob: Blob }): Promise<void> {
  const query = new URLSearchParams({ seq: String(input.seq), lengthSeconds: String(input.lengthSeconds) });
  // The recorder's type carries codecs ("audio/webm;codecs=opus"): the route wants the plain audio type.
  const base = (input.blob.type.split(';')[0] ?? '').trim();
  await apiFetch(`/api/meetings/${encodeURIComponent(input.meetingId)}/live-chunk?${query.toString()}`, {
    method: 'POST',
    headers: { 'content-type': /^audio\/[\w.+-]+$/.test(base) ? base : 'application/octet-stream' },
    body: input.blob,
  });
}

// Join the live pieces of a recording whose final upload never arrived (ADR-0052 L4a, #3126): the recorder's own click. The kernel reads the pieces in the recorder's
// session, seals the join under a fresh audio key and answers how many pieces it joined and which numbers were missing.
export async function assembleLivePieces(meetingId: string): Promise<{ meetingId: string; fileId: string; pieces: number; missing: number[]; lengthSeconds: number }> {
  const response = await apiFetch(`/api/meetings/${encodeURIComponent(meetingId)}/live-assemble`, { method: 'POST' });
  return (await response.json()) as { meetingId: string; fileId: string; pieces: number; missing: number[]; lengthSeconds: number };
}

// One file through a presigned staging upload (plan §7.6): a single-use form from the kernel, the bytes straight to
// the bucket, then the kernel reads them back, hashes them and records the file.
async function uploadStaged(
  file: File,
  purpose: UploadPurpose,
  legalEntityId?: string,
  orgSlug?: string | null,
  onBytes?: ((loaded: number, total: number) => void) | undefined,
  signal?: AbortSignal | undefined,
): Promise<Uploaded> {
  if (file.size > maxBytesFor(purpose)) throw tooLarge(file, purpose);
  if (signal?.aborted) throw abortError();
  const orgOpt = orgSlug !== undefined ? { orgSlug } : {};
  const grant = (await (await apiFetch('/api/files/uploads', { ...orgOpt, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ purpose }), ...(signal ? { signal } : {}) })).json()) as {
    uploadId: string;
    url: string;
    fields: Record<string, string>;
  };
  const form = new FormData();
  for (const [name, value] of Object.entries(grant.fields)) form.append(name, value);
  // The file goes last: S3 ignores fields after it.
  form.append('file', file);
  // No credentials or Ludy headers: the form's signature is the only authorization the bucket sees.
  let storedOk = false;
  try {
    const stored = await sendWithProgress({
      url: grant.url,
      body: form,
      credentials: 'omit',
      onProgress: onBytes,
      signal,
    });
    storedOk = stored.ok;
  } catch (error) {
    if (isUploadAborted(error)) throw error;
    storedOk = false;
  }
  if (!storedOk) throw new ClientError('inbox.storageUploadFailed', (t) => t('inbox.storageUploadFailed', { name: file.name }));
  onBytes?.(file.size, file.size);
  // A busy kernel refuses the completion without using the grant, so the same completion is retried.
  const response = await retryWhileBusy(() =>
    apiFetch(`/api/files/uploads/${grant.uploadId}/complete`, {
      ...orgOpt,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: file.name, purpose, ...(legalEntityId ? { legalEntityId } : {}) }),
      ...(signal ? { signal } : {}),
    }),
  );
  return (await response.json()) as Uploaded;
}

// Bulk intake (#314) sends a file of at most DIRECT_UPLOAD_MAX_BYTES through the kernel even when the store takes
// presigned uploads: a batch of 200 e-invoice XML files would otherwise open 200 upload grants, past the per-user grant
// rate. The kernel refuses a larger one on that path (#432).
// One document of an upload batch, alone in its request, so a refused file never fails the others. legalEntityId: the
// entity it is booked in (#1764), the shell's choice; the kernel checks the uploader sees it, and it never changes.
export async function uploadDocument(file: File, legalEntityId?: string): Promise<Uploaded> {
  if (file.size > MAX_UPLOAD_BYTES) throw tooLarge(file, 'document');
  if (getConfig().uploads === 'presigned' && file.size > DIRECT_UPLOAD_MAX_BYTES) return uploadStaged(file, 'document', legalEntityId);
  const form = new FormData();
  form.append('purpose', 'document');
  if (legalEntityId) form.append('legalEntityId', legalEntityId);
  form.append('file', file);
  const response = await retryWhileBusy(() => apiFetch('/api/files', { method: 'POST', body: form }));
  const { files } = (await response.json()) as { files: Uploaded[] };
  const first = files[0];
  if (!first) throw new ClientError('inbox.storageUploadFailed', (t) => t('inbox.storageUploadFailed', { name: file.name }));
  return first;
}

// The signed agreement of an invoice correction (#2504): a PDF or the photo or scan of the signed paper, stored as an evidence file that is never read as an invoice. Returns its file id.
export async function uploadAgreement(file: File): Promise<string> {
  if (file.size > MAX_UPLOAD_BYTES) throw tooLarge(file, 'agreement');
  const form = new FormData();
  form.append('purpose', 'agreement');
  form.append('file', file);
  // The organization that starts the correction, kept for every try: a switch of organization while the upload waits on a busy retry must never store the agreement in another one.
  const org = getCurrentOrg();
  const response = await retryWhileBusy(() => apiFetch('/api/files', { method: 'POST', body: form, orgSlug: org }));
  const { files } = (await response.json()) as { files: Uploaded[] };
  const first = files[0];
  if (!first) throw new ClientError('inbox.storageUploadFailed', (t) => t('inbox.storageUploadFailed', { name: file.name }));
  return first.fileId;
}

// purpose social: images and videos for a Social post (#372, #414); purpose import: a spreadsheet for a module's import (#465).
// Both are stored but never read as documents. Social videos on direct storage stream as raw bodies (POST /api/files?purpose=social)
// with byte-level progress and AbortSignal cancellation so >100 MB videos never buffer in RAM on the server.
export async function uploadFiles(
  files: File[],
  purpose: UploadPurpose = 'document',
  orgSlug?: string | null,
  options?: UploadFilesOptions,
): Promise<{ files: Uploaded[] }> {
  const signal = options?.signal;
  const report = (fileIndex: number, file: File, loaded: number, total: number) => {
    if (!options?.onProgress) return;
    const safeTotal = Math.max(1, total || file.size || 1);
    const clampedLoaded = Math.min(safeTotal, Math.max(0, loaded));
    options.onProgress({
      loaded: clampedLoaded,
      total: safeTotal,
      percent: Math.min(100, Math.round((clampedLoaded / safeTotal) * 100)),
      fileIndex,
      fileCount: files.length,
      filename: file.name,
    });
  };
  if (getConfig().uploads === 'presigned') {
    const results: Uploaded[] = [];
    for (const [index, file] of files.entries()) {
      report(index, file, 0, file.size);
      results.push(await uploadStaged(file, purpose, undefined, orgSlug, (loaded, total) => report(index, file, loaded, total), signal));
      report(index, file, file.size, file.size);
    }
    return { files: results };
  }
  const orgOpt = orgSlug !== undefined ? { orgSlug } : {};
  const resolvedOrg = orgSlug === undefined ? getCurrentOrg() : orgSlug;
  const send = async (batch: File[]) => {
    const form = new FormData();
    form.append('purpose', purpose);
    for (const file of batch) form.append('file', file);
    return (await (await retryWhileBusy(() => apiFetch('/api/files', { ...orgOpt, method: 'POST', body: form, ...(signal ? { signal } : {}) }))).json()) as { files: Uploaded[] };
  };
  const sendSocialDirect = async (file: File, index: number): Promise<Uploaded[]> => {
    const useRawVideo = isSocialVideoFile(file);
    report(index, file, 0, file.size);
    if (useRawVideo || options?.onProgress || signal) {
      const uploaded = await retryWhileBusy(async () => {
        if (signal?.aborted) throw abortError();
        const headers = await orgHeaders(resolvedOrg);
        let url: string;
        let body: XMLHttpRequestBodyInit;
        if (useRawVideo) {
          const query = new URLSearchParams({ purpose: 'social', filename: file.name });
          url = apiUrl(`/api/files?${query.toString()}`);
          headers['content-type'] = file.type === 'video/quicktime' ? 'video/quicktime' : file.type === 'video/mp4' ? 'video/mp4' : 'application/octet-stream';
          body = file;
        } else {
          url = apiUrl('/api/files');
          const form = new FormData();
          form.append('purpose', 'social');
          form.append('file', file);
          body = form;
        }
        const out = await sendWithProgress({
          url,
          body,
          headers,
          credentials: 'same-origin',
          onProgress: (loaded, total) => report(index, file, loaded, total),
          signal,
          expectJson: true,
        });
        if (!out.ok) {
          throw await apiErrorFromResponse(out.response ?? new Response(null, { status: out.status || 500 }));
        }
        return (out.json as { files: Uploaded[] }).files;
      });
      report(index, file, file.size, file.size);
      return uploaded;
    }
    const out = (await send([file])).files;
    report(index, file, file.size, file.size);
    return out;
  };
  // Social files go one per request, so a video streams cleanly within the server's limit.
  if (purpose !== 'social') return send(files);
  for (const file of files) if (file.size > maxBytesFor(purpose)) throw tooLarge(file, purpose);
  const results: Uploaded[] = [];
  for (const [index, file] of files.entries()) {
    results.push(...(await sendSocialDirect(file, index)));
  }
  return { files: results };
}

const CV_EXTRACT_POLL_INTERVAL_MS = 800;
const CV_EXTRACT_POLL_TIMEOUT_MS = 20_000;

function isRetryableCvPollError(error: unknown): boolean {
  if (
    isUnauthenticated(error) ||
    isMfaRequired(error) ||
    isOrgAccessRevoked(error) ||
    isStepUpRequired(error) ||
    isModuleOff(error) ||
    isServerRefusal(error)
  ) {
    return false;
  }
  const code = (error as { code?: unknown } | null)?.code;
  const status = (error as { status?: unknown } | null)?.status;
  return code === 'UPLOAD_BUSY' || (typeof status === 'number' && status >= 500) || isNetworkFailure(error);
}

async function waitForPollDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function extractRecruitingCv(
  file: File,
  options: { openingId?: string; legalEntityId?: string; lang?: 'vi' | 'en'; useAi?: boolean; orgSlug?: string | null; signal?: AbortSignal } = {},
): Promise<HrCvExtractDraft> {
  if (file.size === 0) {
    throw new ClientError('hrRecruiting.cvExtract.emptyFile', (t) => t('hrRecruiting.cvExtract.emptyFile'));
  }
  if (file.size > HR_CV_MAX_BYTES) {
    throw new ClientError('hrRecruiting.cvExtract.fileTooLarge', (t) => t('hrRecruiting.cvExtract.fileTooLarge'));
  }
  const form = new FormData();
  form.append('file', file, file.name || 'cv');
  if (options.openingId) form.append('openingId', options.openingId);
  if (options.legalEntityId) form.append('legalEntityId', options.legalEntityId);
  if (options.lang) form.append('lang', options.lang);
  if (options.useAi === false) form.append('useAi', 'false');

  const orgOpt = { orgSlug: options.orgSlug === undefined ? getCurrentOrg() : options.orgSlug };
  const initialRes = await retryWhileBusy(() =>
    apiFetch('/api/hr/recruiting/cv-extract', {
      method: 'POST',
      body: form,
      ...(options.signal ? { signal: options.signal } : {}),
      ...orgOpt,
    }),
  );
  let payload = (await initialRes.json()) as HrCvExtractResponse;
  if (payload.status === 'ready') return payload.draft;

  const params = new URLSearchParams();
  if (options.openingId) params.set('openingId', options.openingId);
  if (options.legalEntityId) params.set('legalEntityId', options.legalEntityId);
  if (options.lang) params.set('lang', options.lang);
  if (options.useAi === false) params.set('useAi', 'false');
  const query = params.toString();
  const pollPath = `/api/hr/recruiting/cv-extract/${encodeURIComponent(payload.jobId)}${query ? `?${query}` : ''}`;

  const deadline = Date.now() + CV_EXTRACT_POLL_TIMEOUT_MS;
  let lastTransientError: unknown = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await waitForPollDelay(Math.min(CV_EXTRACT_POLL_INTERVAL_MS, remaining), options.signal);
    const attemptRemaining = deadline - Date.now();
    if (attemptRemaining <= 0) break;
    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => {
      timeoutController.abort(new DOMException('CV extract poll timed out', 'TimeoutError'));
    }, attemptRemaining);
    const pollSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutController.signal])
      : timeoutController.signal;
    try {
      const pollRes = await apiFetch(pollPath, { ...orgOpt, signal: pollSignal });
      lastTransientError = null;
      payload = (await pollRes.json()) as HrCvExtractResponse;
      if (payload.status === 'ready') return payload.draft;
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }
      if (timeoutController.signal.aborted) {
        break;
      }
      if (!isRetryableCvPollError(error)) {
        throw error;
      }
      lastTransientError = error;
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  if (lastTransientError !== null) {
    throw lastTransientError;
  }

  throw new ClientError('hrRecruiting.cvExtract.timedOut', (t) => t('hrRecruiting.cvExtract.timedOut'));
}

const TRANSCRIPT_EXTRACT_POLL_INTERVAL_MS = 800;
const TRANSCRIPT_EXTRACT_POLL_TIMEOUT_MS = 45_000;

export async function extractMeetingTranscriptDocx(
  file: File,
  options: { orgSlug?: string | null; signal?: AbortSignal } = {},
): Promise<TranscriptExtractReady> {
  if (file.size === 0) {
    throw new ApiError('TRANSCRIPT_EXTRACT_NO_FILE', 400, null);
  }
  if (file.size > TRANSCRIPT_EXTRACT_MAX_BYTES) {
    throw new ApiError('TRANSCRIPT_EXTRACT_TOO_LARGE', 413, null);
  }
  const form = new FormData();
  form.append('file', file, file.name || 'transcript.docx');

  const orgOpt = { orgSlug: options.orgSlug === undefined ? getCurrentOrg() : options.orgSlug };
  const initialRes = await retryWhileBusy(() =>
    apiFetch('/api/meetings/transcript-extract', {
      method: 'POST',
      body: form,
      ...(options.signal ? { signal: options.signal } : {}),
      ...orgOpt,
    }),
  );
  let payload = (await initialRes.json()) as TranscriptExtractResponse;
  if (payload.status === 'ready') return payload;

  const pollPath = `/api/meetings/transcript-extract/${encodeURIComponent(payload.jobId)}`;
  const deadline = Date.now() + TRANSCRIPT_EXTRACT_POLL_TIMEOUT_MS;
  let lastTransientError: unknown = null;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await waitForPollDelay(Math.min(TRANSCRIPT_EXTRACT_POLL_INTERVAL_MS, remaining), options.signal);
    const attemptRemaining = deadline - Date.now();
    if (attemptRemaining <= 0) break;
    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => {
      timeoutController.abort(new DOMException('Transcript extract poll timed out', 'TimeoutError'));
    }, attemptRemaining);
    const pollSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutController.signal])
      : timeoutController.signal;
    try {
      const pollRes = await apiFetch(pollPath, { ...orgOpt, signal: pollSignal });
      lastTransientError = null;
      payload = (await pollRes.json()) as TranscriptExtractResponse;
      if (payload.status === 'ready') return payload;
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }
      if (timeoutController.signal.aborted) {
        break;
      }
      if (!isRetryableCvPollError(error)) {
        throw error;
      }
      lastTransientError = error;
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  if (lastTransientError !== null) {
    throw lastTransientError;
  }

  throw new ApiError('TRANSCRIPT_EXTRACT_TIMEOUT', 408, null);
}
