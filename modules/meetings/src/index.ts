// SPDX-License-Identifier: AGPL-3.0-only
export * from './manifest.ts';
export * from './busy.ts';
export * from './meetings.ts';
export { hubCommands } from './hub.ts';
export * from './retention.ts';
export * from './live-header.ts';
export * from './live-notes.ts';
export * from './live-run.ts';
export * from './transcribe.ts';
export * from './transcribe-run.ts';
// The pure counting of a tracked word in a line (#4818), exported so the database counting of the tracker alerts (#4873) can be held to it by a test.
export { countNeedle, lineWords, needleOf } from './tracker-count.ts';
export { itemFlags, itemIsClean } from './results.ts';
export { matchAttendee, parseWhen, plainName } from './summary.ts';
export { ASSIGNEE_CONNECTORS, ASSIGNEE_HONORIFICS } from './assignee-match.ts';
export { setSummaryEnabled } from './summary-run.ts';
export { setBotEnabled, setBotRtmsEnabled } from './bot.ts';
// The key of the text a private summary or chapters result was made from (#5922), as the copy computes it (the route that stores the result hashes the same `transcriptSourceText` of kernel-contract itself).
export { transcriptSourceKey } from './transcript.ts';
export { setMeetingVideoImport } from './import.ts';
// Reading a .docx transcript through the T12 relay (#7688): the file's class, the staged blob's key and the status of a job, for the kernel's upload route and worker job.
export { TRANSCRIPT_EXTRACT_RESULT_MAX_BYTES, classifyTranscriptUpload, transcriptExtractBlobKey, type ClassifiedTranscriptUpload, type TranscriptExtractStatus } from './transcript-extract.ts';
export { translateCommands } from './translate.ts';
export { buildMeetingsHrAttachCommands, buildMeetingsHrAttachQueries, computeHrMinutesKey } from './hr-attach.ts';
export { versionTextProblem } from './minutes-version.ts';
export { lineHash, setTranslationTargets, translationHash } from './translate-run.ts';
export { lookalikesBodyBytes, wordOccurrences } from './transcript-replace.ts';
export type { McpDecision, McpDecisions, McpMeetingRow, McpMeetings, McpMinutes, McpMyMeetings, McpOpenAction, McpOpenActions, McpSearch, McpSearchHit, McpSeriesOpenItems } from './mcp.ts';
export { followupRepliesQuery } from './followup-replies.ts';
export { portalUpdateQueries } from './portal-update.ts';
export { dyBundleMeetingSourceQuery, dyBundleMeetingsVisibleForUserQuery, dyBundleSourceQueries } from './dy-bundle-source.ts';
export { preMeetingBriefSourceQueries, preMeetingBriefUpcomingQuery, preMeetingBriefVisibleForUserQuery } from './pre-meeting-brief-source.ts';
export { resolveAuthorizedScopes } from './context-history.ts';
export { aggregateLabelsInUse, labelsOfMeetings } from './labels.ts';
export type { DyBundleMeetingSource } from '@ludy/kernel-contract';
