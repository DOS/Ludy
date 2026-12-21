// SPDX-License-Identifier: AGPL-3.0-only
// The member's Vy translating the summary of a meeting, the module's side (meetings integrations E1, #3184, plan section 7a, ADR-0049 decision 8). The model's answer lands in the
// member's own Vy result (the row is sealed to them). This command is the member's own click that keeps it: one private row for the member, meeting, stage and language,
// marked as the model's text (tainted) for as long as it exists, named after the run it came from. The row is read by the member alone (row security), shown beside the original as
// "Bản dịch máy", and never the source of anything: no task, mail, post, webhook, search hit or export is made from it. Code, not the model, decided in the agent package what
// each segment shows (a refused segment holds no text); here the answer is read back strictly and held to the text the member reads now.
import { sql } from 'kysely';
import { createHash } from 'node:crypto';
import { zTranscriptTranslationResult, zTranslationCopy, zTranslationCopied, zTranslationResult, type TranscriptPart } from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { TRANSCRIPT_ROW_BYTES_MAX, TRANSLATE_FEATURE, keptParts, lineHash, lockTranslation, readTranscriptLines, readTranslationSource } from './translate-run.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, lockPublishedLines, openMeeting, userOf } from './transcript.ts';
import { dayText, vnDay } from './retention.ts';

const notFound = () => new DomainError('TRANSLATION_RESULT_NOT_FOUND', 404, 'No translation result for this meeting');
const meetingNotFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');

// The command's own clock (ctx.now) when it is a real date, else the wall clock: every expiry and retention check of one copy reads the same instant.
function clockNow(ctx: { now?: Date }): Date {
  return ctx.now instanceof Date && Number.isFinite(ctx.now.getTime()) ? ctx.now : new Date();
}

// Re-reads the meeting after the locks are held: a meeting deleted, hidden from the caller or past its text date while this waited is gone (404), judged on the command's clock.
async function assertMeetingOpen(ctx: CommandContext, meetingId: string, now: Date): Promise<void> {
  const row = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!row || (row.text_day !== null && dayText(row.text_day) <= vnDay(now))) throw meetingNotFound();
}

// A part is kept only when its line still exists with the text the part translated (a yes or no, never the text).
function isCurrentPart(lineById: ReadonlyMap<string, { text: string }>, part: TranscriptPart): boolean {
  const line = lineById.get(part.k);
  return line !== undefined && lineHash(line.text) === part.h;
}

// The copy of a finished transcript run (E2, #3185) into the member's own transcript row, held to the lines the member reads NOW: a part is kept only when its line still exists and has
// the text the part translated (the hash), so a line corrected or replaced while the model worked is never kept as if it were of the text on screen. The parts earlier runs kept stay
// (a later run replaces only the parts it made), the model's text stays tainted, and the row names the run it was last made from.
async function copyTranscript(ctx: CommandContext, input: { meetingId: string; runId: string }, userId: string, raw: unknown, now: Date) {
  const stale = () => new DomainError('TRANSLATION_STALE', 409, 'The transcript changed while it was being translated; translate again');
  let body;
  try {
    body = zTranscriptTranslationResult.parse(raw);
  } catch {
    throw new DomainError('TRANSLATION_RESULT_INVALID', 422, 'The translation result cannot be read');
  }
  // One copy for the member at a time (two tabs asking for the same run would both read the row and both write it), taken before the lines are read so the copy holds to the lines as
  // the other copy left them.
  await lockTranslation(ctx.trx, ctx.orgId, userId);
  await assertMeetingOpen(ctx, input.meetingId, now).catch(() => {
    throw stale();
  });
  const read = await readTranscriptLines(ctx.trx, ctx.orgId, input.meetingId, body.to).catch((error: unknown) => {
    if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') throw stale();
    throw error;
  });
  if (!read || read.stage !== body.stage || read.from !== body.from || read.to !== body.to) throw stale();
  const lineById = new Map(read.lines.map((l) => [l.id, l]));
  const fresh = body.parts.filter((p) => isCurrentPart(lineById, p));
  if (fresh.length === 0) throw stale();
  const kept = await keptParts(ctx.trx, ctx.orgId, userId, input.meetingId, body.stage, body.to);
  const merged = new Map<string, TranscriptPart>();
  // An earlier part stays only while its line still has the text it translated: a line edited or redacted since then drops its old translation.
  for (const part of kept.parts) if (isCurrentPart(lineById, part)) merged.set(part.k, part);
  for (const part of fresh) merged.set(part.k, part);
  // In the order of the transcript.
  const ordered = read.lines.flatMap((l) => {
    const part = merged.get(l.id);
    return part ? [part] : [];
  });
  const json = JSON.stringify(ordered);
  if (Buffer.byteLength(json, 'utf8') > TRANSCRIPT_ROW_BYTES_MAX) throw new DomainError('TRANSLATION_TOO_LARGE', 422, 'The translation is larger than a row holds');
  await ctx.trx
    .deleteFrom('ludy_meetings.translation')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', input.meetingId)
    .where('member_user_id', '=', userId)
    .where('kind', '=', 'transcript')
    .where('target_language', '=', body.to)
    .where('source_stage', '=', body.stage)
    .execute();
  await ctx.trx
    .insertInto('ludy_meetings.translation')
    .values({
      org_id: ctx.orgId,
      meeting_id: input.meetingId,
      member_user_id: userId,
      kind: 'transcript',
      target_language: body.to,
      source_stage: body.stage,
      // A fingerprint of the parts kept (their lines and the text hashes), not of any text.
      source_hash: createHash('sha256').update(JSON.stringify(ordered.map((p) => [p.k, p.h]))).digest('hex'),
      body: sql`${json}::jsonb`,
      tainted: true,
      source_run_id: input.runId,
    })
    .execute();
  const refused = fresh.filter((p) => p.s === 'refused').length;
  const warned = fresh.filter((p) => p.s === 'warn').length;
  // Ids, the stage, the language and counts: never a word of either text (the audit trail is anchored and cannot be erased).
  ctx.audit({ meetingId: input.meetingId, runId: input.runId, stage: body.stage, language: body.to, segments: fresh.length, refused, warned, kept: ordered.length });
  return zTranslationCopied.parse({ meetingId: input.meetingId, stage: body.stage, segments: fresh.length, refused, warned });
}

export const translationCopyResult = defineCommand({
  name: 'meetings.translation.copy_result',
  input: zTranslationCopy,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('TRANSLATE_OFF', 422, 'Translation by Vy is not turned on here');
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id === userId) {
      // The recorder holds the meeting row FOR SHARE (as meetings.summary.start does), so the erasure of a person's data, which holds it FOR NO KEY UPDATE, and this copy serialize: either
      // the copy commits first and the erasure then drops its row, or the erasure commits first and the copy re-reads the redacted original, whose hash no longer matches. A meeting
      // deleted (or handed to another recorder) while this waited returns no row and is gone.
      const held = await ctx.trx.selectFrom('ludy_meetings.meeting').select('id').where('org_id', '=', ctx.orgId).where('id', '=', input.meetingId).forShare().executeTakeFirst();
      if (!held) throw meetingNotFound();
    } else {
      // Any other reader cannot hold the meeting row (the UPDATE policy admits the recorder only, and a locking clause needs it: the row would silently not be locked), so the copy takes
      // the shared lock of the published lines instead, as a highlight's check does, and the recorder's publish waits for it or it for the publish.
      await lockPublishedLines(ctx.trx, ctx.orgId, input.meetingId, 'read');
    }
    // The member's own result, read in the member's own context (the row is sealed to its member). A run of another meeting or feature is not this one.
    const found = await ctx
      .query<{ status: string; feature: string; subjectType: string; subjectId: string; body: string | null; expiresAt: string }>('kernel.member_vy.result.get', { runId: input.runId })
      .catch((error: unknown) => {
        // The kernel's own refusal for a run that is not the caller's or does not exist.
        if (error instanceof DomainError && error.code === 'RESULT_NOT_FOUND') throw notFound();
        throw error;
      });
    if (found.status !== 'ok') throw notFound();
    const result = found.value;
    if (result.feature !== TRANSLATE_FEATURE || result.subjectType !== 'meeting' || result.subjectId !== input.meetingId) throw notFound();
    // An answer past its expiry is gone for the member, as the kernel's own read treats it.
    // An expiry that cannot be read is treated as passed (fail closed).
    const expiresMs = typeof result.expiresAt === 'string' ? Date.parse(result.expiresAt) : Number.NaN;
    if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) throw notFound();
    if (result.status !== 'ready' || result.body === null) throw new DomainError('TRANSLATION_RESULT_NOT_READY', 409, 'The translation is not finished');
    // The body is the model's, checked once by the agent package; it is read back strictly here and never trusted for its shape. A transcript run's body is a transcript copy (E2).
    let raw: unknown;
    try {
      raw = JSON.parse(result.body);
    } catch {
      throw new DomainError('TRANSLATION_RESULT_INVALID', 422, 'The translation result cannot be read');
    }
    if (typeof raw === 'object' && raw !== null && (raw as { kind?: unknown }).kind === 'transcript') return copyTranscript(ctx, input, userId, raw, now);
    let body;
    try {
      body = zTranslationResult.parse(raw);
    } catch {
      throw new DomainError('TRANSLATION_RESULT_INVALID', 422, 'The translation result cannot be read');
    }
    // Held to what the member reads NOW: the same original (its hash), the language pair of the meeting and the same segments in the same order. A summary edited, replaced or
    // unpublished while the model worked makes the answer stale, and a stale answer is never kept as if it were of the text on screen.
    // One copy for the member at a time: two tabs keeping the same summary translation serialize here instead of both deleting and one failing on the unique row.
    await lockTranslation(ctx.trx, ctx.orgId, userId);
    await assertMeetingOpen(ctx, input.meetingId, now);
    const source = await readTranslationSource(ctx.trx, ctx.orgId, userId, input.meetingId, body.stage, body.to).catch((error: unknown) => {
      if (error instanceof DomainError && (error.code === 'TRANSLATION_NOT_FOUND' || error.code === 'TRANSLATION_NOTHING')) throw new DomainError('TRANSLATION_STALE', 409, 'The summary changed while it was being translated; translate again');
      throw error;
    });
    if (source.hash !== body.hash || source.from !== body.from || source.to !== body.to || source.segments.length !== body.segments.length || source.segments.some((s, i) => s.key !== body.segments[i]?.key)) {
      throw new DomainError('TRANSLATION_STALE', 409, 'The summary changed while it was being translated; translate again');
    }
    // One translation for the member, meeting, stage and language: a new one replaces the earlier (the member asked again), and the model's text stays tainted.
    await ctx.trx
      .deleteFrom('ludy_meetings.translation')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('member_user_id', '=', userId)
      .where('kind', '=', 'summary')
      .where('target_language', '=', body.to)
      .where('source_stage', '=', body.stage)
      .execute();
    await ctx.trx
      .insertInto('ludy_meetings.translation')
      .values({
        org_id: ctx.orgId,
        meeting_id: input.meetingId,
        member_user_id: userId,
        kind: 'summary',
        target_language: body.to,
        source_stage: body.stage,
        source_hash: body.hash,
        body: sql`${JSON.stringify(body.segments)}::jsonb`,
        tainted: true,
        source_run_id: input.runId,
      })
      .execute();
    const refused = body.segments.filter((s) => s.state === 'refused').length;
    const warned = body.segments.filter((s) => s.state === 'warn').length;
    // Ids, the stage, the language and counts: never a word of either text (the audit trail is anchored and cannot be erased).
    ctx.audit({ meetingId: input.meetingId, runId: input.runId, stage: body.stage, language: body.to, segments: body.segments.length, refused, warned });
    return zTranslationCopied.parse({ meetingId: input.meetingId, stage: body.stage, segments: body.segments.length, refused, warned });
  },
});

// Deletes the member's own draft translations for a meeting (zero reads), called by draft redaction so hidden values cannot return from cached translations.
export async function dropDraftTranslationsForMember(
  trx: CommandContext['trx'],
  orgId: string,
  meetingId: string,
  memberUserId: string,
): Promise<number> {
  const res = await trx
    .deleteFrom('ludy_meetings.translation')
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('member_user_id', '=', memberUserId)
    .where('source_stage', '=', 'draft')
    .executeTakeFirst();
  return Number(res.numDeletedRows ?? 0);
}

export const translateCommands = [translationCopyResult];
