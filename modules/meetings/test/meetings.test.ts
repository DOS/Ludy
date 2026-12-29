// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  IMPORT_CONSENT_METHODS,
  IMPORT_CONSENT_NOTICE_VERSION,
  IMPORT_CONSENT_NOTICE_VERSIONS,
  IMPORT_WRITTEN_CONSENT_NOTICE_VERSION,
  KNOWN_CONSENT_NOTICE_VERSIONS,
  consentMethodAllowed,
  importConsentMethodsFor,
  importConsentNoticeVersionFor,
  zMeetingCreate,
  zMeetingImportStart,
} from '@ludy/kernel-contract';
import {
  AUDIO_MAX_BYTES,
  AUDIO_RETENTION_DAYS,
  CONSENT_NOTICE_VERSION,
  MEETING,
  meetingsManifest,
  TEXT_RETENTION_DAYS,
  VIDEO_MAX_BYTES,
  VIDEO_RETENTION_DAYS,
} from '../src/manifest.ts';
import {
  meetingAudioRead,
  meetingGet,
  meetingList,
  meetingMediaMeta,
  mediaExtension,
  meetingMediaRecord,
  meetingVideoRead,
  meetingVisibleIds,
  meetingsCommands,
  meetingsQueries,
} from '../src/meetings.ts';

describe('meetings manifest and constants', () => {
  it('exposes the expected manifest properties', () => {
    expect(meetingsManifest.id).toBe('meetings');
    expect(meetingsManifest.dependsOn).toEqual(['kernel']);
    expect(meetingsManifest.tables.ludy_meetings.meeting).toBeDefined();
    expect(meetingsManifest.tables.ludy_meetings.meeting_reader).toBeDefined();
    expect(meetingsManifest.tables.ludy_meetings.audio_segment).toBeDefined();
    expect(meetingsManifest.tables.ludy_meetings.meeting_video).toBeDefined();
    expect(meetingsManifest.tables.ludy_meetings.media_key).toBeDefined();
    expect(meetingsManifest.routes).toHaveLength(8);
    expect(meetingsManifest.routes[0].path).toBe('meetings');
    expect(meetingsManifest.routes[1].path).toBe('meetings/record');
    expect(meetingsManifest.routes[2].path).toBe('meetings/sample');
    expect(meetingsManifest.routes[3].path).toBe('meetings/reel');
    expect(meetingsManifest.routes[4].path).toBe('meetings/knowledge');
    expect(meetingsManifest.routes[5].path).toBe('meetings/insights');
    expect(meetingsManifest.routes[6].path).toBe('meetings/$id');
    // The printable minutes, outside the org's frame (A4, #3162).
    expect(meetingsManifest.routes[7].path).toBe('print/meeting-minutes/$id');
    // One menu item, in the Cộng tác app next to the team's tasks and notes (#3225).
    expect(meetingsManifest.nav).toEqual([{ app: 'teamwork', group: 'work', path: 'meetings', label: 'meetings' }]);
  });

  it('exposes MEETING columns and sensitive media_key configuration', () => {
    expect(MEETING).toBeDefined();
    expect(MEETING['org_id']).toBe('internal');
    expect(MEETING['id']).toBe('internal');
    expect(MEETING['recorder_user_id']).toBe('internal');
    expect(MEETING['consent_method']).toBe('internal');
    expect(MEETING['audio_retention_date']).toBe('internal');
    expect(MEETING['title']).toBe('pii');

    const mediaKey = meetingsManifest.tables.ludy_meetings.media_key;
    expect(mediaKey['wrapped_key']).toBe('sensitive');
  });

  it('enforces retention and file size constants', () => {
    expect(AUDIO_MAX_BYTES).toBe(300 * 1024 * 1024);
    expect(VIDEO_MAX_BYTES).toBe(2 * 1024 * 1024 * 1024);
    expect(AUDIO_RETENTION_DAYS).toBe(30);
    expect(VIDEO_RETENTION_DAYS).toBe(7);
    expect(TEXT_RETENTION_DAYS).toBe(365);
    expect(CONSENT_NOTICE_VERSION).toBe('2026-11-v1');
  });
});

describe('meetings commands and queries construction', () => {
  it('exposes all required commands', () => {
    const names = meetingsCommands.map((c) => c.name);
    expect(names).toEqual([
      'meetings.meeting.create',
      'meetings.media.record',
      'meetings.meeting.recording_stopped',
      'meetings.meeting.delete',
      'meetings.meeting.owner_delete',
      'meetings.meeting.owner_list',
      'meetings.reader.add',
      'meetings.reader.remove',
      'meetings.media_key.reseal',
      'meetings.settings.set',
      'meetings.consent_policy.set',
      'meetings.minutes_esign.set',
      'meetings.minutes_link.switch.set',
      'meetings.minutes_link.create',
      'meetings.minutes_link.revoke',
      'meetings.minutes.attach_hr',
      'meetings.minutes.detach_hr',
      'meetings.retention.shred',
      'meetings.shred.replay',
      'meetings.media.discard',
      'meetings.transcript.draft_store',
      'meetings.transcript.correct',
      'meetings.transcript.merge_lines',
      'meetings.transcript.replace_word',
      'meetings.transcript.word_lookalikes_start',
      'meetings.transcript.redact',
      'meetings.transcript.start',
      'meetings.transcript.cancel',
      'meetings.post_call.mark_used',
      'meetings.transcript.copy_result',
      'meetings.minutes.set_template',
      'meetings.summary.save',
      'meetings.action_item.create',
      'meetings.action_item.edit',
      'meetings.action_item.delete',
      'meetings.result.publish',
      'meetings.action_item.accept',
      'meetings.action_item.dismiss',
      'meetings.action_item.accept_clean',
      'meetings.notes.save',
      'meetings.notes.append',
      'meetings.chapters.save',
      'meetings.tracker.add',
      'meetings.tracker.remove',
      'meetings.tracker.alert_set',
      'meetings.tracker.alert_notice',
      'meetings.highlight.add',
      'meetings.highlight.remove',
      'meetings.label.add',
      'meetings.label.remove',
      'meetings.chapters.start',
      'meetings.title.start',
      'meetings.meeting.rename',
      'meetings.meeting.set_place',
      'meetings.commitments.start',
      'meetings.template_suggest.start',
      'meetings.open_points.start',
      'meetings.decision_conflict.start',
      'meetings.pay_promise.start',
      'meetings.procedure.start',
      'meetings.catch_up.start',
      'meetings.chat_recap.start',
      'meetings.share_check.start',
      'meetings.notes_minutes.start',
      'meetings.sales_insight.start',
      'meetings.label.suggest_start',
      'meetings.summary.copy_result',
      'meetings.chapters.copy_result',
      'meetings.notes_minutes.apply',
      'meetings.procedure.save',
      'meetings.speaker.name',
      'meetings.speaker.guess_start',
      'meetings.series.set',
      'meetings.series.nudge',
      'meetings.template.create',
      'meetings.template.update',
      'meetings.template.archive',
      'meetings.minutes_version.publish',
      'meetings.minutes_version.unpublish',
      'meetings.glossary.add',
      'meetings.glossary.update',
      'meetings.glossary.remove',
      'meetings.draft.review',
      'meetings.summary.start',
      'meetings.summary.ready',
      'meetings.post_call.summary_ready',
      'meetings.summary.ready_notice',
      'meetings.summary_mail.set',
      'meetings.translation.copy_result',
      'meetings.translate.start',
      'meetings.translation.transcript_start',
      'meetings.translation.transcript_stop',
      'meetings.ask.start',
      'meetings.brief.start',
      'meetings.brief.store_lines',
      'meetings.brief_draft.save',
      'meetings.brief_draft.remove',
      'meetings.brief_draft.put_to_notes',
      'meetings.digest.start',
      'meetings.open_focus.start',
      'meetings.customer_voice.start',
      'meetings.project_status.start',
      'meetings.voice_cue.draft',
      'meetings.morning.set',
      'meetings.morning.notice',
      'meetings.weekly.set',
      'meetings.weekly.notice',
      'meetings.assignee.start',
      'meetings.adherence.start',
      'meetings.agenda.set_read_events',
      'meetings.agenda.clear',
      'meetings.agenda.link',
      'meetings.agenda.replace',
      'meetings.chat.channel_save',
      'meetings.chat.channel_remove',
      'meetings.chat.post',
      'meetings.chat.queued',
      'meetings.chat.record',
      'meetings.chat.reseal',
      'meetings.link.add',
      'meetings.link.remove',
      'meetings.followup.send',
      'meetings.followup.note_start',
      'meetings.followup.reply_start',
      'meetings.quote_check.start',
      'meetings.deal_update.start',
      'meetings.deal_update.confirm',
      'meetings.next.confirm',
      'meetings.live.chunk',
      'meetings.capture.heartbeat',
      'meetings.capture.detach_event',
      'meetings.bot.start',
      'meetings.bot.chunk',
      'meetings.bot.confirm_notice',
      'meetings.bot.stop',
      'meetings.bot.stream_ended',
      'meetings.live.assemble_record',
      'meetings.live.start',
      'meetings.live.stop',
      'meetings.live.notes_start',
      'meetings.live.tick',
      'meetings.live.notes_copy',
      'meetings.hook.set',
      'meetings.hook.rotate_secret',
      'meetings.hook.clear',
      'meetings.hook.test',
      'meetings.hooks.switch.set',
      'meetings.hook.queued',
      'meetings.hook.record',
      'meetings.import.start',
      'meetings.import.discard_empty',
      'meetings.import.take_transcript',
      'meetings.import.transcript_file',
      'meetings.transcript.attach_file',
      'meetings.sample.dismiss',
      'meetings.transcript_extract.request',
      'meetings.transcript_extract.complete',
      'meetings.hub.schedule',
      'meetings.hub.start_instant',
      'meetings.hub.join_by_link',
    ]);

    expect(meetingMediaRecord.name).toBe('meetings.media.record');
    for (const cmd of meetingsCommands) {
      expect(cmd.handler).toBeTypeOf('function');
    }
  });

  it('exposes meetings queries', () => {
    const names = meetingsQueries.map((q) => q.name);
    expect(names).toEqual([
      'meetings.meeting.list',
      'meetings.meeting.get',
      'meetings.meeting.visible_ids',
      'meetings.meeting.extension_status',
      'meetings.meeting.recording_now',
      'meetings.meeting.audio_read',
      'meetings.meeting.video_read',
      'meetings.meeting.media_meta',
      'meetings.settings.get',
      'meetings.consent_policy.get',
      'meetings.minutes_esign.get',
      'meetings.minutes_link.switch.get',
      'meetings.minutes_link.list',
      'meetings.minutes_link.org_list',
      'meetings.minutes.hr_links',
      'meetings.minutes.hr_status',
      'meetings.media.orphan_keys',
      'meetings.transcript.get',
      'meetings.transcript.word_matches',
      'meetings.transcript.word_matches_batch',
      'meetings.transcript.word_lookalikes_status',
      'meetings.transcript.redact_candidates',
      'meetings.search',
      'meetings.decisions.list',
      'meetings.decisions.ask_lines',
      'meetings.transcript.status',
      'meetings.post_call.owner',
      'meetings.result.get',
      'meetings.action_item.source',
      'meetings.notes.get',
      'meetings.chapters.get',
      'meetings.chapters.status',
      'meetings.title.status',
      'meetings.commitments.status',
      'meetings.template.suggest',
      'meetings.template_suggest.status',
      'meetings.open_points.status',
      'meetings.decision_conflict.status',
      'meetings.decision_conflict.facts',
      'meetings.procedure.status',
      'meetings.procedure.facts',
      'meetings.catch_up.status',
      'meetings.catch_up.facts',
      'meetings.chat_recap.status',
      'meetings.chat_recap.facts',
      'meetings.share_check.status',
      'meetings.share_check.facts',
      'meetings.notes_minutes.status',
      'meetings.notes_minutes.facts',
      'meetings.sales_insight.status',
      'meetings.sales_insight.facts',
      'meetings.label.suggest_status',
      'meetings.notes.preview',
      'meetings.summary.attendees',
      'meetings.speaker.suggestions',
      'meetings.speaker.guess_status',
      'meetings.speaker.guess_facts',
      'meetings.series.open_items',
      'meetings.series.context_history',
      'meetings.action_item.open_list',
      'meetings.template.list',
      'meetings.minutes_version.get',
      'meetings.glossary.list',
      'meetings.glossary.for_meeting',
      'meetings.summary.status',
      'meetings.translation.source',
      'meetings.translation.status',
      'meetings.translation.get',
      'meetings.translation.transcript_status',
      'meetings.translation.transcript_source',
      'meetings.translation.transcript_get',
      'meetings.ask.lines',
      'meetings.ask.status',
      'meetings.brief.facts',
      'meetings.brief.daily_facts',
      'meetings.brief.status',
      'meetings.brief_draft.list',
      'meetings.digest.facts',
      'meetings.digest.status',
      'meetings.open_focus.status',
      'meetings.customer_voice.facts',
      'meetings.customer_voice.status',
      'meetings.project_status.facts',
      'meetings.project_status.status',
      'meetings.deal.minutes_excerpt',
      'meetings.load.week',
      'meetings.tracker.list',
      'meetings.tracker.hits',
      'meetings.tracker.week',
      'meetings.tracker.alert_get',
      'meetings.highlight.list',
      'meetings.highlight.list_reel',
      'meetings.label.list',
      'meetings.label.in_use',
      'meetings.minutes_docx.download',
      'meetings.today.facts',
      'meetings.today.home',
      'meetings.morning.get',
      'meetings.morning.mail_content',
      'meetings.summary_ready.mail_content',
      'meetings.summary_mail.get',
      'meetings.weekly.get',
      'meetings.assignee.facts',
      'meetings.assignee.status',
      'meetings.adherence.agenda',
      'meetings.adherence.facts',
      'meetings.adherence.status',
      'meetings.agenda.list',
      'meetings.agenda.next',
      'meetings.agenda.prep',
      'meetings.agenda.suggest',
      'meetings.agenda.attendee_hashes',
      'meetings.capture.suggest',
      'meetings.chat.channels',
      'meetings.chat.preview',
      'meetings.chat.status',
      'meetings.chat.delivery',
      'meetings.chat.target',
      'meetings.link.list',
      'meetings.link.by_target',
      'meetings.link.project_card',
      'meetings.link.suggest',
      'meetings.meeting.link_targets',
      'meetings.pay_promise.check',
      'meetings.pay_promise.status',
      'meetings.pay_promise.facts',
      'meetings.reminder.overdue_items',
      'meetings.reminder.words_access',
      'meetings.followup.draft',
      'meetings.followup.note_status',
      'meetings.followup.replies',
      'meetings.followup.reply_status',
      'meetings.followup.reply_facts',
      'meetings.quote_check.status',
      'meetings.quote_check.facts',
      'meetings.deal_update.status',
      'meetings.deal_update.facts',
      'meetings.dy_bundle.source',
      'meetings.dy_bundle.visible_for_user',
      'meetings.pre_meeting_brief.upcoming',
      'meetings.pre_meeting_brief.visible_for_user',
      'meetings.next.status',
      'meetings.live.status',
      'meetings.live.notes_input',
      'meetings.live.assemble_plan',
      'meetings.bot.status',
      'meetings.hook.get',
      'meetings.hook.delivery',
      'meetings.hook.target',
      'meetings.mcp.list',
      'meetings.mcp.minutes',
      'meetings.mcp.open_actions',
      'meetings.mcp.series_open_items',
      'meetings.mcp.decisions',
      'meetings.mcp.search',
      'meetings.mcp.visible_ids',
      'meetings.mcp.my_meetings',
      'meetings.transcript.download',
      'meetings.speaking_style.get',
      'meetings.sample.status',
      'meetings.portal_update.source',
      'meetings.transcript_extract.authorize',
      'meetings.transcript_extract.status',
    ]);

    expect(meetingList.name).toBe('meetings.meeting.list');
    expect(meetingGet.name).toBe('meetings.meeting.get');
    expect(meetingVisibleIds.name).toBe('meetings.meeting.visible_ids');
    expect(meetingAudioRead.name).toBe('meetings.meeting.audio_read');
    expect(meetingVideoRead.name).toBe('meetings.meeting.video_read');
    expect(meetingMediaMeta.name).toBe('meetings.meeting.media_meta');
  });

  it('opts only meetings.brief.daily_facts into memberVy with narrow CRM reads and no sensitive, stream, or mcp flags', () => {
    const optedIn = meetingsQueries.filter((q) => q.memberVy !== undefined);
    expect(optedIn.map((q) => q.name)).toEqual(['meetings.brief.daily_facts']);
    const dailyFacts = optedIn[0]!;
    expect(dailyFacts.access).toEqual(['owner', 'admin', 'member']);
    expect(dailyFacts.memberVy).toEqual({ reads: ['crm.deal.get', 'crm.deal.list', 'crm.stage.list'] });
    expect(dailyFacts.sensitive).toBeUndefined();
    expect(dailyFacts.stream).toBeUndefined();
    expect(dailyFacts.mcp).toBeUndefined();
  });
});

describe('mediaExtension (#2703)', () => {
  it('names the stored file by the sniffed container', () => {
    expect(mediaExtension('audio/ogg', 'audio')).toBe('ogg');
    expect(mediaExtension('audio/webm', 'audio')).toBe('webm');
    expect(mediaExtension('audio/mp4', 'audio')).toBe('m4a');
    expect(mediaExtension('audio/mpeg', 'audio')).toBe('mp3');
    expect(mediaExtension('audio/wav', 'audio')).toBe('wav');
    expect(mediaExtension('video/webm', 'video')).toBe('webm');
    expect(mediaExtension('video/mp4', 'video')).toBe('mp4');
  });

  it('falls back for an unknown type', () => {
    expect(mediaExtension('application/x-unknown', 'audio')).toBe('bin');
    expect(mediaExtension('application/x-unknown', 'video')).toBe('mp4');
  });
});

describe('zMeetingImportStart consent methods (#3289)', () => {
  const base = {
    recordingId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b',
    consentNoticeVersion: IMPORT_CONSENT_NOTICE_VERSION,
    consentConfirmed: true as const,
  };

  it('defaults to platform_notice and accepts written import methods (in_invite, in_writing)', () => {
    const defaulted = zMeetingImportStart.parse(base);
    expect(defaulted.consentMethod).toBe('platform_notice');
    for (const consentMethod of IMPORT_CONSENT_METHODS) {
      const parsed = zMeetingImportStart.safeParse({ ...base, consentMethod, consentNoticeVersion: importConsentNoticeVersionFor(consentMethod) });
      expect(parsed.success, consentMethod).toBe(true);
    }
  });

  it('records the notice version of the method: the platform text for platform_notice, the written text for the written methods (#5824)', () => {
    expect(importConsentNoticeVersionFor('platform_notice')).toBe(IMPORT_CONSENT_NOTICE_VERSION);
    expect(importConsentNoticeVersionFor('in_invite')).toBe(IMPORT_WRITTEN_CONSENT_NOTICE_VERSION);
    expect(importConsentNoticeVersionFor('in_writing')).toBe(IMPORT_WRITTEN_CONSENT_NOTICE_VERSION);
    expect(IMPORT_WRITTEN_CONSENT_NOTICE_VERSION).not.toBe(IMPORT_CONSENT_NOTICE_VERSION);
    expect(IMPORT_WRITTEN_CONSENT_NOTICE_VERSION.length).toBeLessThanOrEqual(20);
    // The other method's version is refused, and a default platform_notice with the written version too.
    for (const consentMethod of ['in_invite', 'in_writing'] as const) {
      expect(zMeetingImportStart.safeParse({ ...base, consentMethod, consentNoticeVersion: IMPORT_CONSENT_NOTICE_VERSION }).success, consentMethod).toBe(false);
    }
    expect(zMeetingImportStart.safeParse({ ...base, consentNoticeVersion: IMPORT_WRITTEN_CONSENT_NOTICE_VERSION }).success).toBe(false);
    expect(zMeetingImportStart.safeParse({ ...base, consentMethod: 'platform_notice', consentNoticeVersion: IMPORT_WRITTEN_CONSENT_NOTICE_VERSION }).success).toBe(false);
  });

  it('a live meeting never records an import version, and every import version is a known one (#5824)', () => {
    for (const version of IMPORT_CONSENT_NOTICE_VERSIONS) {
      expect(KNOWN_CONSENT_NOTICE_VERSIONS).toContain(version);
      expect(zMeetingCreate.safeParse({ title: 'Họp', consentMethod: 'in_call_chat', consentNoticeVersion: version }).success, version).toBe(false);
    }
  });

  it('rejects non-written live methods, wrong notice version, and unconfirmed consent', () => {
    for (const consentMethod of ['told_at_start', 'in_call_chat']) {
      expect(zMeetingImportStart.safeParse({ ...base, consentMethod }).success, consentMethod).toBe(false);
    }
    expect(zMeetingImportStart.safeParse({ ...base, consentNoticeVersion: '2026-11-v1' }).success).toBe(false);
    expect(zMeetingImportStart.safeParse({ ...base, consentConfirmed: false }).success).toBe(false);
  });

  it('filters import consent methods by org consent policy', () => {
    expect(importConsentMethodsFor('standard')).toEqual(['platform_notice', 'in_invite', 'in_writing']);
    expect(importConsentMethodsFor('strict')).toEqual(['in_invite', 'in_writing']);
    expect(consentMethodAllowed('strict', 'platform_notice')).toBe(false);
    expect(consentMethodAllowed('strict', 'in_invite')).toBe(true);
    expect(consentMethodAllowed('strict', 'in_writing')).toBe(true);
  });
});
