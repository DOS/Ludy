// SPDX-License-Identifier: AGPL-3.0-only
// The transcript of a meeting as a file (#4817, plan docs/plan/meetings.md L19), the module's side.
//
// meetings.transcript.download   the lines the caller may read, as plain text, SRT or a Word file. A sensitive read: each one leaves an audit row naming the meeting, with no text in it.
//
// The reader rule is the transcript page's (meetings.transcript.get): the meeting is opened under the caller's own row security and text period (a meeting the caller does not read, or whose
// text has gone, is a 404), and the lines are read under the same row security, so a reader gets the published lines and the recorder their draft while one exists. Redaction rewrites the rows,
// so a hidden value is not in the file. With no line the answer is TRANSCRIPT_EXPORT_EMPTY (409). Nothing is written, and no model is used.
import { sql } from 'kysely';
import { TRANSCRIPT_EXPORT_MIMES, zTranscriptExport, zTranscriptExportInput, type TranscriptExport } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { readingStage } from './reading-stage.ts';
import { dayText, vnDay } from './retention.ts';
import { renderTranscriptExport, transcriptFilename } from './transcript-export-file.ts';
import { ROLES, userOf } from './transcript.ts';

/** Maximum transcript_segment rows loaded per transcript export. */
export const TRANSCRIPT_EXPORT_LINES_MAX = 10_000;

const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');

export interface TranscriptExportMeetingRow {
  id: string;
  title: string;
  started_at: Date | string | null;
  created_at: Date | string;
}

function parseFiniteDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? date : null;
}

/** Deterministic clock helper compatible with QueryContext callers (honors finite ctx.now when provided). */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return parseFiniteDate(ctx.now) ?? new Date();
}

/** Resolves the Vietnam calendar day (YYYY-MM-DD) for a meeting, falling back started_at -> created_at -> fallbackNow. */
export function resolveMeetingDay(
  times: {
    started_at: Date | string | null | undefined;
    created_at: Date | string | null | undefined;
  },
  fallbackNow: Date,
): string {
  const safeFallback = parseFiniteDate(fallbackNow) ?? new Date();
  const moment = parseFiniteDate(times.started_at) ?? parseFiniteDate(times.created_at) ?? safeFallback;
  return vnDay(moment);
}

/**
 * Loads meeting metadata and text retention date in a single tenant-scoped query under caller RLS,
 * failing closed with 404 MEETING_NOT_FOUND when unreadable, deleted, or past its text retention date.
 */
export async function readTranscriptExportMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined },
  meetingId: string,
  now: Date = clockNow(ctx),
): Promise<TranscriptExportMeetingRow> {
  const safeNow = parseFiniteDate(now) ?? new Date();
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'title', 'started_at', 'created_at', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(safeNow))) {
    throw notFound();
  }
  return {
    id: meeting.id,
    title: meeting.title,
    started_at: meeting.started_at,
    created_at: meeting.created_at,
  };
}

export const transcriptDownload = defineQuery({
  name: 'meetings.transcript.download',
  input: zTranscriptExportInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<TranscriptExport> => {
    userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await readTranscriptExportMeeting(ctx, input.meetingId, now);
    // The stage the caller sees on the page: their draft while one exists, else the published lines.
    const stage = await readingStage(ctx.trx, ctx.orgId, input.meetingId);
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.transcript_segment')
      .select([
        sql<string>`start_seconds::text`.as('start_seconds'),
        sql<string>`end_seconds::text`.as('end_seconds'),
        'speaker_label',
        'text',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', stage)
      .orderBy('start_seconds')
      .orderBy('id')
      .limit(TRANSCRIPT_EXPORT_LINES_MAX)
      .execute();
    if (rows.length === 0) throw new DomainError('TRANSCRIPT_EXPORT_EMPTY', 409, 'There is no transcript to download');
    const lines = rows.map((r) => ({
      startSeconds: Number(r.start_seconds),
      endSeconds: Number(r.end_seconds),
      speakerLabel: r.speaker_label,
      text: r.text,
    }));
    const day = resolveMeetingDay(meeting, now);
    const rendered = renderTranscriptExport(input.format, lines, { title: meeting.title, day });
    if (!rendered) throw new DomainError('TRANSCRIPT_EXPORT_EMPTY', 409, 'There is no transcript to download');
    const bytes = Buffer.from(rendered.bytes.buffer, rendered.bytes.byteOffset, rendered.bytes.byteLength);
    return zTranscriptExport.parse({
      format: input.format,
      filename: transcriptFilename(meeting.title, day, input.format),
      mimeType: TRANSCRIPT_EXPORT_MIMES[input.format],
      bytes: bytes.length,
      lines: rendered.lines,
      contentBase64: bytes.toString('base64'),
    });
  },
});

export const transcriptExportQueries = [transcriptDownload];
