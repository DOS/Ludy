// SPDX-License-Identifier: AGPL-3.0-only
// The worker's side of transcription as the recorder's own Vy (issue #2578, M4b, ADR-0049 stage B; extended in #13450 for post-call
// private auto-transcribe + auto-summary chaining). One job per run:
//   - Manual click (`autoStart` absent/false): carries `{ orgId, meetingId, runId, agentId }` from meetings.transcript.requested.
//   - Post-call automated (`autoStart: true`): triggered by `meetings.media.recorded` (audio). Resolves `recorder_user_id` and template
//     metadata authoritatively from the meeting record via `meetings.post_call.owner` (never trusting event payloads), opens a
//     private `member_vy` run via `kernel.member_vy.run.start_daily` (re-checking active member, vy.use, all 4 AI kill switches, and
//     RunMeter.admit), marks `audio_used_at` via `meetings.post_call.mark_used`, transcribes, and upon success chains `meetings.summary`
//     strictly inside the recorder's private `member_vy` context via `MeetingsSummaryWriter` (never writing org-visible meeting tables).
//     A summary stored as ready is announced to the recorder (`meetings.post_call.summary_ready`: the in-app notice, the push, and the
//     sealed rich post-meeting summary email of #3730 / #13619).
// A job is never retried by the queue: another try would send the audio to the provider again; the recorder can start it again manually.
import { AiBudgetExhaustedError, mergeChunkTranscripts, transcribeChunks, withAiScope, TranscriptionError, type AiMeter, type TranscribeConfig, type TranscribeInput, type TranscriptSegment } from '@ludy/agent';
import {
  extractSummaryMailPreview,
  templateSections,
  type MeetingLanguage,
  type MeetingSummaryTemplate,
  type TemplateSection,
} from '@ludy/kernel-contract';
import {
  DomainError,
  decryptBlobBuffer,
  memberVyRuntime,
  readVerified,
  unwrapMediaKeyWithSubkey,
  type BlobStore,
  type CredentialBroker,
  type MemberVyRuntime,
  type Runtime,
  type SystemActor,
} from '@ludy/kernel-runtime';
import type { MediaMeasurer } from './meetings-measure.ts';
import { MEMBER_VY_RUN_ERROR_CODES, type MemberVyRunErrorCode } from '@ludy/kernel';
import { decodeTranscriptResult, encodeTranscriptResult, TRANSCRIPT_RESULT_MAX } from '@ludy/mod-meetings';
import type { BillingSnapshotPort } from '@ludy/kernel';
import { memberVyRunMeter } from './ai-meter.ts';

export interface MeetingsSummaryWriteInput {
  orgId: string;
  memberUserId: string;
  agentId: string;
  memberRunId: string;
  meter: AiMeter;
  segments: ReadonlyArray<{ startSeconds: number; endSeconds: number; speakerLabel: string; text: string }>;
  language: MeetingLanguage;
  template: { code: MeetingSummaryTemplate; sections: readonly TemplateSection[]; hash?: string | null };
  glossary: readonly string[];
}

export interface MeetingsSummaryWriter {
  writePostCallSummary(input: MeetingsSummaryWriteInput): Promise<{ body: string } | { errorCode: string }>;
}

export type MeetingsTranscribeJob =
  | {
      orgId: string;
      meetingId: string;
      runId: string;
      agentId: string;
      autoStart?: false;
    }
  | {
      orgId: string;
      meetingId: string;
      autoStart: true;
      deferAttempt?: number;
    };

// Bounded backoff schedule for post-call auto-transcribe when the recorder already has another active
// meetings.transcribe run in flight (VY_RUN_BUSY, #13488): 6 deferred rounds totaling ~22.5 minutes before
// stopping cleanly (audio_used_at stays unset and zero audio is sent or billed, so manual start still works).
export const MEETINGS_TRANSCRIBE_BUSY_DELAYS_SECONDS = [30, 60, 120, 240, 300, 600] as const;
export const MEETINGS_TRANSCRIBE_BUSY_MAX_ATTEMPTS = MEETINGS_TRANSCRIBE_BUSY_DELAYS_SECONDS.length;

export interface MeetingsTranscribeBusyDeferral {
  data: { orgId: string; meetingId: string; autoStart: true; deferAttempt: number };
  keyTail: string;
  startAfterSeconds: number;
}

export function meetingsTranscribeBusyDeferral(job: MeetingsTranscribeJob): MeetingsTranscribeBusyDeferral | null {
  if (job.autoStart !== true) return null;
  if (job.deferAttempt !== undefined && (!Number.isInteger(job.deferAttempt) || job.deferAttempt < 0)) return null;
  const currentAttempt = job.deferAttempt ?? 0;
  if (currentAttempt >= MEETINGS_TRANSCRIBE_BUSY_MAX_ATTEMPTS) return null;
  const nextAttempt = currentAttempt + 1;
  const startAfterSeconds = MEETINGS_TRANSCRIBE_BUSY_DELAYS_SECONDS[currentAttempt]!;
  return {
    data: { orgId: job.orgId, meetingId: job.meetingId, autoStart: true, deferAttempt: nextAttempt },
    keyTail: `auto:${job.meetingId}:defer:${nextAttempt}`,
    startAfterSeconds,
  };
}

// Decide whether a meetings.media.recorded outbox payload represents a verified complete audio recording eligible for
// automated post-call transcription (#13450). Recovery joins (complete === false, or legacy joinedFromPieces without complete)
// are never auto-transcribed so audio_used_at stays unset and a late complete upload can still replace the joined audio (#3187).
export function shouldAutoTranscribeRecordedMedia(payload: Record<string, unknown>): boolean {
  if (payload.kind !== 'audio') return false;
  if (payload.complete === true) return true;
  if (payload.complete === false) return false;
  return payload.joinedFromPieces === false;
}

export interface MeetingsTranscribeDeps {
  runtime: Runtime;
  store: BlobStore;
  broker: CredentialBroker;
  // Measures every chunk it decrypts in crove-media before the meter sees it (#2985): the stored length is never what is charged.
  measurer: MediaMeasurer;
  provider: TranscribeConfig;
  // Optional post-call private Vy summary writer (#13450); null skips auto-summary while keeping transcription active.
  summaryWriter?: MeetingsSummaryWriter | null | undefined;
  // The deployment's prices (AI_PRICE_*): a transcription call is priced by its audio minutes.
  price: { inputPerMTok: string; outputPerMTok: string; audioPerMinute: string };
  billingSnapshot?: BillingSnapshotPort | undefined;
}

interface PostCallMeetingOwner {
  meetingId: string;
  recorderUserId: string;
}

interface PostCallSummaryTemplateMeta {
  summaryTemplate: MeetingSummaryTemplate;
  minutesTemplateSections: TemplateSection[] | null;
  minutesTemplateHash: string | null;
}

const SYSTEM: SystemActor = { type: 'system', component: 'meetings.transcribe' };
// One audio object the sandbox made is at most a 10 minute chunk; the cap keeps a wrong row from filling memory.
const SEGMENT_CIPHERTEXT_MAX = 64 * 1024 * 1024;
// About what a 100000 character result row holds (an hour and a half of speech); longer meetings are refused before any call.
export const TRANSCRIPT_MAX_SECONDS = 90 * 60;

const EXPECTED_AUTO_SKIP_CODES = new Set<string>([
  'AI_BUDGET_EXHAUSTED',
  'VY_NOT_ALLOWED',
  'VY_RUN_BUSY',
  'MODULE_OFF',
  'TENANT_NOT_ACTIVE',
  'FORBIDDEN',
  'KILL_SWITCH_ON',
  'MEETING_NOT_FOUND',
  'SOURCE_RESULT_GONE',
]);

interface RunAudio {
  language: string;
  // Names that may be spoken in the meeting (#3499), as the door read them for the recorder; the transcription client cuts and cleans them before they leave.
  terms?: string[];
  summaryTemplate?: MeetingSummaryTemplate;
  minutesTemplateSections?: TemplateSection[] | null;
  minutesTemplateHash?: string | null;
  keyId: string;
  wrappedKey: Buffer | Uint8Array;
  segments: Array<{ order: number; startOffsetSeconds: number; lengthSeconds: number; fileId: string; storageKey: string; generation: string | null; sizeBytes: number; sha256: string; contentType: string }>;
}

// The fixed code a failure is stored under: a word from the kernel's list (MEMBER_VY_RUN_ERROR_CODES, the same one the database checks), never the error's text. A failure
// with no word of its own on the list is TRANSCRIBE_FAILED, so a run is always closed and never left running by a code the database would refuse.
export function failureCode(error: unknown): MemberVyRunErrorCode {
  let code: string = 'TRANSCRIBE_FAILED';
  if (error instanceof AiBudgetExhaustedError) code = 'AI_BUDGET_EXHAUSTED';
  else if (error instanceof TranscriptionError) code = `TRANSCRIBE_${error.kind.toUpperCase()}`;
  else if (error instanceof DomainError) {
    if (error.code === 'KILL_SWITCH_ON') code = 'AI_STOPPED';
    else if (error.code === 'BUDGET_EXHAUSTED') code = 'AI_BUDGET_EXHAUSTED';
    else if (error.code === 'MEDIA_PROBE_UNAVAILABLE') code = 'TRANSCRIBE_UNAVAILABLE';
    else if (error.code === 'MEDIA_TOO_LONG') code = 'TRANSCRIPT_TOO_LONG';
    else code = error.code;
  }
  return (MEMBER_VY_RUN_ERROR_CODES as readonly string[]).includes(code) ? (code as MemberVyRunErrorCode) : 'TRANSCRIBE_FAILED';
}

function summaryFailureCode(code: string): MemberVyRunErrorCode {
  if ((MEMBER_VY_RUN_ERROR_CODES as readonly string[]).includes(code)) return code as MemberVyRunErrorCode;
  if (code === 'KILL_SWITCH_ON') return 'AI_STOPPED';
  if (code === 'BUDGET_EXHAUSTED') return 'AI_BUDGET_EXHAUSTED';
  if (code === 'SOURCE_RESULT_GONE' || code === 'VY_RUN_NOT_LIVE') return 'RUN_CANCELLED';
  if (code === 'SUMMARY_TIMEOUT') return 'TRANSCRIBE_TIMEOUT';
  if (code === 'SUMMARY_TOO_LONG') return 'TRANSCRIPT_TOO_LONG';
  return 'TRANSCRIBE_FAILED';
}

// One chunk of the recording, fetched and decrypted. The audio door is opened again for every chunk: it re-checks the whole gate (the meeting still exists, its key is
// not shredded, the recorder still reads it, the run is live), so a meeting deleted, shredded or taken from the recorder mid-run stops the run before the next chunk
// is read, let alone sent. The key and the plaintext live only as long as this call.
async function openChunk(
  deps: MeetingsTranscribeDeps,
  target: { orgId: string; meetingId: string },
  vy: MemberVyRuntime,
  order: number,
): Promise<{ input: TranscribeInput; chunks: number }> {
  const audio = await vy.execute<RunAudio>('kernel.member_vy.meeting_audio.open', { meetingId: target.meetingId });
  const segment = audio.segments.find((s) => s.order === order);
  if (!segment) throw new DomainError('AUDIO_NOT_FOUND', 404, 'Meeting audio not found');
  const info = 'crove.meetings.v1|wrap';
  const { broker } = deps;
  const subkey = broker.deriveKey ? broker.deriveKey(audio.keyId, info) : broker.derive && broker.keyId === audio.keyId ? broker.derive(info) : null;
  if (!subkey) throw new DomainError('MEDIA_KEY_UNAVAILABLE', 503, 'Media decryption key unavailable');
  const binding = { orgId: target.orgId, meetingId: target.meetingId, kind: 'audio' as const };
  let dataKey: Buffer | null = null;
  try {
    dataKey = unwrapMediaKeyWithSubkey(Buffer.from(audio.wrappedKey), { ...binding, keyId: audio.keyId }, subkey);
    const ciphertext = await readVerified(deps.store, { key: segment.storageKey, generation: segment.generation, sha256: segment.sha256 }, SEGMENT_CIPHERTEXT_MAX);
    const plain = decryptBlobBuffer(Buffer.from(ciphertext), dataKey, binding);
    const copy = new Uint8Array(plain);
    plain.fill(0);
    // The length the meter charges is what crove-media measures in these bytes, never the stored one: a row written before the sandbox
    // measured uploads (or any wrong row) carries a length nobody checked. A sandbox that is down fails the run before a call is made.
    let measured: number;
    try {
      measured = await deps.measurer.measureBytes('audio', copy);
    } catch (error) {
      copy.fill(0);
      throw error;
    }
    return { input: { audio: copy, mimeType: segment.contentType, language: audio.language === 'en' ? 'en' : 'vi', lengthSeconds: measured, offsetSeconds: segment.startOffsetSeconds, terms: audio.terms ?? [] }, chunks: audio.segments.length };
  } finally {
    dataKey?.fill(0);
    subkey.fill(0);
  }
}

async function chainPostCallSummary(
  deps: MeetingsTranscribeDeps,
  owner: PostCallMeetingOwner,
  templateMeta: PostCallSummaryTemplateMeta,
  orgId: string,
  meetingId: string,
  sourceTranscriptResultId: string,
  segments: ReadonlyArray<TranscriptSegment>,
  language: MeetingLanguage,
  glossary: readonly string[],
): Promise<void> {
  const writer = deps.summaryWriter;
  if (!writer || segments.length === 0) return;
  if (templateMeta.summaryTemplate === 'custom' && (!templateMeta.minutesTemplateSections || !templateMeta.minutesTemplateHash)) {
    return;
  }
  const template =
    templateMeta.summaryTemplate === 'custom' && templateMeta.minutesTemplateSections && templateMeta.minutesTemplateHash
      ? {
          code: templateMeta.summaryTemplate,
          sections: templateSections(templateMeta.summaryTemplate, templateMeta.minutesTemplateSections),
          hash: templateMeta.minutesTemplateHash,
        }
      : {
          code: templateMeta.summaryTemplate,
          sections: templateSections(templateMeta.summaryTemplate),
        };
  // Re-verify the meeting still exists, is active, and belongs to the same recorder before opening a summary run
  // so a concurrent delete/redaction between transcribe finish and summary start never spends budget or orphans a row.
  const preCheck = await deps.runtime.query<PostCallMeetingOwner | null>(
    'meetings.post_call.owner',
    { meetingId, requireUnused: false },
    { actor: SYSTEM, orgId },
  );
  if (!preCheck || preCheck.recorderUserId.toLowerCase() !== owner.recorderUserId.toLowerCase()) {
    return;
  }
  let started: { runId: string; resultId: string; agentId: string };
  try {
    // Bind the chained meetings.summary run to the exact source transcript result row (#13488):
    // start_daily acquires FOR SHARE on the meeting row (serializing with redact, personal_erase, and delete)
    // and verifies the bound source transcript result still exists, is ready, and has not expired before inserting the run.
    started = await deps.runtime.execute<{ runId: string; resultId: string; agentId: string }>(
      'kernel.member_vy.run.start_daily',
      {
        userId: owner.recorderUserId,
        feature: 'meetings.summary',
        subjectId: meetingId,
        sourceResultId: sourceTranscriptResultId,
      },
      { actor: SYSTEM, orgId },
    );
  } catch (error: unknown) {
    if (error instanceof DomainError && EXPECTED_AUTO_SKIP_CODES.has(error.code)) {
      console.log(`[meetings-transcribe] org ${orgId.slice(0, 8)} auto-summary skipped ${error.code}`);
      return;
    }
    console.error(
      `[meetings-transcribe] org ${orgId.slice(0, 8)} auto-summary start failed`,
      error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
    );
    return;
  }

  const summaryVy = memberVyRuntime(deps.runtime, orgId, { agentId: started.agentId, runId: started.runId });
  const summaryMeter = memberVyRunMeter({
    runtime: deps.runtime,
    vy: summaryVy,
    actor: SYSTEM,
    orgId,
    agentId: started.agentId,
    price: deps.price,
    billingSnapshot: deps.billingSnapshot,
  });
  let summaryCode: MemberVyRunErrorCode | null = null;
  let ready = false;
  let writtenBody: string | null = null;
  try {
    // Re-check once more AFTER start_daily created the summary run row: if the meeting was deleted in the narrow race
    // right before start_daily committed (so the DELETE trigger did not see this run), cancel immediately without calling AI.
    const postStartOwner = await deps.runtime.query<PostCallMeetingOwner | null>(
      'meetings.post_call.owner',
      { meetingId, requireUnused: false },
      { actor: SYSTEM, orgId },
    );
    if (!postStartOwner || postStartOwner.recorderUserId.toLowerCase() !== owner.recorderUserId.toLowerCase()) {
      summaryCode = 'RUN_CANCELLED';
      await summaryVy
        .execute('kernel.member_vy.result.store', { runId: started.runId, outcome: { status: 'failed', errorCode: summaryCode } })
        .catch(() => undefined);
    } else {
      const written = await writer.writePostCallSummary({
        orgId,
        memberUserId: owner.recorderUserId,
        agentId: started.agentId,
        memberRunId: started.runId,
        meter: summaryMeter,
        segments,
        language,
        template,
        glossary,
      });
      if ('body' in written) {
        const stored = await summaryVy.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', {
          runId: started.runId,
          outcome: { status: 'ready', body: written.body },
        });
        if (!stored.stored) summaryCode = 'AI_STOPPED';
        else if (stored.status === 'ready') {
          ready = true;
          writtenBody = written.body;
        }
      } else {
        summaryCode = summaryFailureCode(written.errorCode);
        await summaryVy
          .execute('kernel.member_vy.result.store', { runId: started.runId, outcome: { status: 'failed', errorCode: summaryCode } })
          .catch(() => undefined);
      }
    }
  } catch (error: unknown) {
    summaryCode = error instanceof DomainError ? summaryFailureCode(error.code) : summaryFailureCode(failureCode(error));
    await summaryVy
      .execute('kernel.member_vy.result.store', { runId: started.runId, outcome: { status: 'failed', errorCode: summaryCode } })
      .catch(() => undefined);
  } finally {
    await deps.runtime
      .execute('kernel.member_vy.run.finish', { runId: started.runId, errorCode: summaryCode }, { actor: SYSTEM, orgId })
      .catch((error: unknown) => {
        console.error(
          `[meetings-transcribe] org ${orgId.slice(0, 8)} could not close auto-summary run ${started.runId.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      });
  }
  // Nobody was at the screen for this run, so the recorder is told as after a run they clicked (#13392, #13619).
  // Best effort: a notice that could not be queued never fails the summary, and a failed or stopped run sends nothing.
  if (ready && summaryCode === null) {
    const preview = writtenBody !== null ? extractSummaryMailPreview(writtenBody) : undefined;
    await deps.runtime
      .execute(
        'meetings.post_call.summary_ready',
        { meetingId, runId: started.runId, language, ...(preview ? { preview } : {}) },
        { actor: SYSTEM, orgId },
      )
      .catch((error: unknown) => {
        console.error(
          `[meetings-transcribe] org ${orgId.slice(0, 8)} auto-summary ready notice not written`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      });
  }
  console.log(
    `[meetings-transcribe] org ${orgId.slice(0, 8)} auto-summary run ${started.runId.slice(0, 8)} ${summaryCode === null ? 'succeeded' : `failed ${summaryCode}`}`,
  );
}

// One run, start to end. Returns the state it left the run in; never throws for a failed or skipped run, only for a lost database.
export async function runMeetingsTranscribe(deps: MeetingsTranscribeDeps, job: MeetingsTranscribeJob): Promise<'succeeded' | 'failed' | 'skipped' | 'busy'> {
  let runId: string;
  let agentId: string;
  let transcribeResultId: string | null = null;
  let owner: PostCallMeetingOwner | null = null;

  if (job.autoStart === true) {
    owner = await deps.runtime.query<PostCallMeetingOwner | null>(
      'meetings.post_call.owner',
      { meetingId: job.meetingId },
      { actor: SYSTEM, orgId: job.orgId },
    );
    if (!owner) {
      return 'skipped';
    }
    try {
      const started = await deps.runtime.execute<{ runId: string; resultId: string; agentId: string }>(
        'kernel.member_vy.run.start_daily',
        { userId: owner.recorderUserId, feature: 'meetings.transcribe', subjectId: job.meetingId },
        { actor: SYSTEM, orgId: job.orgId },
      );
      runId = started.runId;
      agentId = started.agentId;
      transcribeResultId = started.resultId;
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_BUSY') {
        console.log(`[meetings-transcribe] org ${job.orgId.slice(0, 8)} auto-transcribe deferred VY_RUN_BUSY`);
        return 'busy';
      }
      if (error instanceof DomainError && EXPECTED_AUTO_SKIP_CODES.has(error.code)) {
        console.log(`[meetings-transcribe] org ${job.orgId.slice(0, 8)} auto-transcribe skipped ${error.code}`);
        return 'skipped';
      }
      console.error(
        `[meetings-transcribe] org ${job.orgId.slice(0, 8)} auto-transcribe start failed`,
        error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
      );
      return 'failed';
    }
  } else {
    runId = job.runId;
    agentId = job.agentId;
  }

  const vy = memberVyRuntime(deps.runtime, job.orgId, { agentId, runId });
  let code: string | null = null;
  let transcribedSegments: TranscriptSegment[] = [];
  let transcribedLanguage: MeetingLanguage = 'vi';
  let transcribedTerms: string[] = [];
  let templateMeta: PostCallSummaryTemplateMeta = {
    summaryTemplate: 'general',
    minutesTemplateSections: null,
    minutesTemplateHash: null,
  };
  try {
    if (job.autoStart === true) {
      // Stamp audio_used_at BEFORE reading or sending any audio so a late full-blob upload cannot swap the joined recording mid-transcription.
      const marked = await deps.runtime.execute<{ meetingId: string; marked: boolean }>(
        'meetings.post_call.mark_used',
        { meetingId: job.meetingId },
        { actor: SYSTEM, orgId: job.orgId },
      );
      if (marked?.marked !== true) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting audio could not be locked for transcription');
      }
    }
    const audio = await vy.execute<RunAudio>('kernel.member_vy.meeting_audio.open', { meetingId: job.meetingId });
    transcribedLanguage = audio.language === 'en' ? 'en' : 'vi';
    transcribedTerms = audio.terms ?? [];
    templateMeta = {
      summaryTemplate: audio.summaryTemplate ?? 'general',
      minutesTemplateSections: audio.minutesTemplateSections ?? null,
      minutesTemplateHash: audio.minutesTemplateHash ?? null,
    };
    // A transcript past what one result row holds fails whatever is done, so it is refused before any chunk is sent and charged.
    if (audio.segments.reduce((n, seg) => n + seg.lengthSeconds, 0) > TRANSCRIPT_MAX_SECONDS) throw new DomainError('TRANSCRIPT_TOO_LONG', 422, 'The meeting is too long to transcribe in one go');
    const scope = {
      orgId: job.orgId,
      agentId,
      memberRunId: runId,
      meter: memberVyRunMeter({ runtime: deps.runtime, vy, actor: SYSTEM, orgId: job.orgId, agentId, price: deps.price, billingSnapshot: deps.billingSnapshot }),
    };
    // One chunk at a time, the gate of the audio door passed again before each one (openChunk), then the chunk behind the meter (its admit enters the context once more).
    const done: TranscriptSegment[][] = [];
    let measuredTotal = 0;
    for (const { order } of [...audio.segments].sort((a, b) => a.order - b.order)) {
      const { input } = await openChunk(deps, { orgId: job.orgId, meetingId: job.meetingId }, vy, order);
      try {
        // The same limit as above, on the measured seconds, before the chunk is sent and charged.
        measuredTotal += input.lengthSeconds;
        if (measuredTotal > TRANSCRIPT_MAX_SECONDS) throw new DomainError('TRANSCRIPT_TOO_LONG', 422, 'The meeting is too long to transcribe in one go');
        done.push(await withAiScope(scope, () => transcribeChunks(deps.provider, [input])));
      } finally {
        // The plaintext chunk is zeroed whether the provider answered or not.
        input.audio.fill(0);
      }
    }
    const segments = mergeChunkTranscripts(done);
    const body = encodeTranscriptResult(segments);
    if (segments.length === 0) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'The recording holds no speech');
    if (body.length > TRANSCRIPT_RESULT_MAX) throw new DomainError('TRANSCRIPT_TOO_LONG', 422, 'The transcript is longer than a result holds');
    // What is stored is exactly what the recorder's copy accepts: a result that would fail the copy fails the run here, with a fixed code.
    const validatedSegments = decodeTranscriptResult(body);
    const stored = await vy.execute<{ stored: boolean; status: 'ready' | 'failed' }>('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } });
    // A kill switch or a spent budget that appeared since the last admit makes the store keep a failed result, not the text: the run is failed too.
    if (!stored.stored) code = 'AI_STOPPED';
    else if (job.autoStart === true) transcribedSegments = validatedSegments;
  } catch (error: unknown) {
    code = failureCode(error);
    // Best effort: when the context itself is refused (the member left, a switch is on) there is nothing to write and the finish below fails the result.
    await vy.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'failed', errorCode: code } }).catch(() => undefined);
  }
  await deps.runtime.execute('kernel.member_vy.run.finish', { runId, errorCode: code }, { actor: SYSTEM, orgId: job.orgId }).catch((error: unknown) => {
    console.error(`[meetings-transcribe] org ${job.orgId.slice(0, 8)} could not close run ${runId.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
  });
  console.log(`[meetings-transcribe] org ${job.orgId.slice(0, 8)} run ${runId.slice(0, 8)} ${code === null ? 'succeeded' : `failed ${code}`}`);

  if (code === null && job.autoStart === true && owner !== null && transcribeResultId !== null && transcribedSegments.length > 0) {
    try {
      await chainPostCallSummary(
        deps,
        owner,
        templateMeta,
        job.orgId,
        job.meetingId,
        transcribeResultId,
        [...transcribedSegments],
        transcribedLanguage,
        [...transcribedTerms],
      );
    } finally {
      transcribedSegments.length = 0;
      transcribedTerms.length = 0;
    }
  } else {
    transcribedSegments.length = 0;
    transcribedTerms.length = 0;
  }

  return code === null ? 'succeeded' : 'failed';
}
