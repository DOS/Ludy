// SPDX-License-Identifier: AGPL-3.0-only
import { MODULE_SCREENS, columns, defineModule } from '@ludy/kernel-contract';

export const meetingsManifest = defineModule({
  id: 'meetings',
  dependsOn: ['kernel'],
  tables: {
    ludy_meetings: {
      // What the recorder keeps of a meeting beyond the transcript (#2580): the summary with its decisions, and the action items. Free text, personal data.
      action_item: columns(
        ['org_id', 'id', 'meeting_id', 'who_parsed', 'when_parsed', 'transcript_seconds', 'stage', 'status', 'flags', 'tainted', 'task_id', 'accepted_by', 'accepted_at', 'dismissed_by', 'dismissed_at', 'source_run_id', 'created_at', 'updated_at'],
        { title: 'pii', who_drafted: 'pii', when_drafted: 'pii' },
      ),
      audio_segment: columns([
        'org_id',
        'id',
        'meeting_id',
        'file_id',
        'segment_order',
        'start_offset_seconds',
        'length_seconds',
        // True for a recording joined from the live pieces, which a late complete upload may replace (#3187).
        'joined_from_pieces',
        'created_at',
      ]),
      // The meeting bot's session (ADR-0052 L4b-2, #6080): the SHA-256 of the one-time capture grant (never the grant), the platform, a state and times. Definer-only: no login role reads it, and no content, join address or title is held (the RTMS columns hold Zoom's stream ids, the key made of them and the stream's addresses, until the session ends, #7112).
      bot_session: columns(['org_id', 'id', 'meeting_id', 'recorder_user_id', 'platform', 'status', 'created_at', 'expires_at', 'claimed_at', 'ended_at', 'token_expires_at', 'notice_confirmed_at', 'last_chunk_at', 'rtms_requested_at', 'rtms_bound_at'], { grant_hash: 'sensitive', token_hash: 'sensitive', rtms_stream_key: 'sensitive', rtms_meeting_uuid: 'sensitive', rtms_stream_id: 'sensitive', rtms_server_urls: 'sensitive' }),
      // A member's own Google Calendar meetings, read to suggest "record this meeting" (B1, #3165): title, start, end, time zone, a join address and the number of invitees, never an invitee address, a description or an attachment. Read by the member alone.
      calendar_agenda: columns(
        [
          'org_id',
          'id',
          'connection_id',
          'user_id',
          'external_id',
          'starts_at',
          'ends_at',
          'all_day',
          'rsvp_status',
          'time_zone',
          'invitee_count',
          'meeting_id',
          // A hash of the provider and the recurring event id (md5, kept as a uuid), never the provider's own id (#3542).
          'series_id',
          // Keyed HMAC-SHA256 hashes (ludy_kernel.email_exact_hash) of synced invitee emails for matching CRM contacts (#4991 PM1); no raw email stored.
          'attendee_email_hashes',
          'updated_at',
        ],
        { title: 'pii', join_url: 'sensitive' },
      ),
      // The record that a call is being captured right now (ADR-0055 slice 1, #4123): the kind of client, the times and a hash that tells one call from another. No content, no address, no title.
      capture_session: columns(['org_id', 'id', 'meeting_id', 'recorder_user_id', 'kind', 'agenda_id', 'meeting_key', 'started_at', 'last_seen_at', 'ended_at', 'ended_reason']),
      // The org's channels for minutes, Slack or Teams (B4, #3168): a name and the address's host. No secret: the address is sealed in chat_channel_target.
      chat_channel: columns(['org_id', 'id', 'kind', 'label', 'host', 'created_by', 'created_at', 'updated_at']),
      // The sealed address of a minutes channel (B4, #3168): definer-only, opened by the worker's job (the API seals it and never opens it).
      chat_channel_target: columns(['org_id', 'id', 'channel_id', 'key_id', 'sealed_at'], { envelope: 'sensitive' }),
      // The recorder's log of minutes posted to a channel (B4, #3168): ids, a state, the status, a code and hashes; never the text.
      chat_post: columns(['org_id', 'id', 'meeting_id', 'channel_id', 'user_id', 'facts_key', 'text_hash', 'state', 'attempts', 'http_status', 'code', 'created_at', 'handed_at', 'sending_at', 'settled_at']),
      // The message of a queued post (B4, #3168): definer-only, deleted when the post settles. The body is the meeting's text, personal data.
      chat_post_body: columns(['org_id', 'id', 'post_id', 'created_at'], { body: 'pii' }),
      // The glossary an org's owner or admin keeps (#4043): terms (a product, an acronym, jargon) Vy spells the org's way. Plain text the org wrote; the settings screen asks for no people's names
      // or personal details, and the command refuses an email or web address and a number. Nothing here is a meeting's own text.
      glossary_term: columns(['org_id', 'id', 'term', 'created_by', 'created_at', 'updated_at']),
      // One event of a member's minutes webhook (member_hook, A6, #3164): the body holds the text the recorder approved and is set to NULL the moment the delivery settles, so afterwards the row is ids, a status and times.
      hook_delivery: columns(['org_id', 'id', 'hook_id', 'meeting_id', 'type', 'status', 'attempts', 'last_code', 'created_at', 'handed_at', 'sent_at'], { body: 'pii' }),
      // The pieces of about 15 seconds a recorder sends while a live-notes meeting runs (ADR-0052 L4a, #3109): order, the ciphertext's file row, size and the recorder's own length. No key, no text.
      live_chunk: columns(['org_id', 'id', 'meeting_id', 'seq', 'file_id', 'size_bytes', 'length_seconds', 'created_at']),
      // The live transcript preview of a meeting being recorded (ADR-0052 L4a, #3110): the recorder's alone, replaced by the batch transcript. Its text is personal data.
      live_line: columns(['org_id', 'id', 'meeting_id', 'seq', 'start_seconds', 'end_seconds', 'tainted', 'source_run_id', 'created_at'], { text: 'pii' }),
      media_key: columns(
        ['org_id', 'id', 'meeting_id', 'key_id', 'kind', 'created_at'],
        { wrapped_key: 'sensitive' },
      ),
      meeting: columns(
        [
          'org_id',
          'id',
          'recorder_user_id',
          'visibility',
          'language',
          'status',
          'started_at',
          'ended_at',
          'length_seconds',
          'keep_video',
          'live_notes',
          'extension_token_id',
          'consent_method',
          'consent_confirmed_by',
          'consent_confirmed_at',
          'consent_notice_version',
          // A code (tab_closed, mic_lost, ...), never text or personal data (A1, #3159).
          'recording_stop_reason',
          // When a transcription or summary was started on the recording (#3187): a joined recording is replaced only while this is empty.
          'audio_used_at',
          // A code (general, briefing, customer, supplier, one_on_one), never text (A4, #3162).
          'summary_template',
          'audio_retention_date',
          'text_retention_date',
          // The series the meeting is in: a random id, or the hash of the recurring calendar event it was linked to (#3542). Never text.
          'series_id',
          // The meeting's own copy of the org template it was summarized with (#3578): its name, its sections and their hash. Layout the org wrote, not personal data (the class 'internal':
          // listed here, not under a personal class); the settings screen asks for no names or personal details in a template.
          'minutes_template_name',
          'minutes_template_sections',
          'minutes_template_hash',
          // True while the draft is a platform's transcript that was cut (#3922): a flag, never text.
          'platform_transcript_cut',
          // Meetings Hub operational provider metadata and AI Minutes auto-attach flag (#13369): non-PII codes, opaque id and boolean only.
          'meeting_provider',
          'external_meeting_id',
          'auto_attach_minutes',
          'created_at',
          'updated_at',
        ],
        { title: 'pii', place: 'pii' },
      ),
      // A member's own pre-meeting facts draft for an event or booking tied to a contact (#4991 PM1): read, written, and deleted by that member alone.
      meeting_brief_draft: columns(['org_id', 'id', 'user_id', 'target_kind', 'target_id', 'party_id', 'created_at', 'updated_at'], { body: 'pii' }),
      // The chapters (table of contents) of a meeting (#3844): a title and the second of the transcript line it starts at; a draft the recorder reads, published for the readers. A title is plain text, personal data.
      meeting_chapter: columns(['org_id', 'id', 'meeting_id', 'stage', 'position', 'start_seconds', 'tainted', 'source_run_id', 'created_at', 'updated_at'], { title: 'pii' }),
      // The highlights of a meeting (#4819): the two seconds a mark covers and who made it; ids and times, no text (the lines are read from the transcript).
      meeting_highlight: columns(['org_id', 'id', 'meeting_id', 'created_by', 'start_seconds', 'end_seconds', 'created_at']),
      // The labels of a meeting (#4955): a short plain text the recorder typed, and who typed it; no transcript text. A label may still name a person, so it is personal data (#4964): the finder and the erasure reach it.
      meeting_label: columns(['org_id', 'id', 'meeting_id', 'created_by', 'created_at'], { label: 'pii' }),
      // Links of a meeting to a party, a deal, a calendar event and a project (L1, #2587, #5887): ids and a time, no text.
      meeting_link: columns(['org_id', 'id', 'meeting_id', 'party_id', 'deal_id', 'calendar_event_id', 'created_by', 'created_at', 'project_id']),
      // The recorder's own rough notes of a meeting (A5, #3163): read, written and deleted by the recorder alone. Free text, personal data.
      meeting_note: columns(['org_id', 'id', 'meeting_id', 'created_at', 'updated_at'], { body: 'pii' }),
      meeting_reader: columns(['org_id', 'id', 'meeting_id', 'user_id', 'created_at']),
      meeting_result: columns(['org_id', 'id', 'meeting_id', 'feature', 'stage', 'tainted', 'source_run_id', 'created_at', 'updated_at'], { summary: 'pii', decisions: 'pii' }),
      meeting_video: columns([
        'org_id',
        'id',
        'meeting_id',
        'file_id',
        'length_seconds',
        'video_retention_date',
        'created_at',
      ]),
      // A member's own webhook for the minutes they publish (A6, #3164): definer-only. The address can carry a token in its path and the sealed secret is the broker's envelope, so both are sensitive.
      member_hook: columns(['org_id', 'id', 'user_id', 'fields', 'enabled', 'paused_reason', 'secret_hint', 'previous_until', 'failing_since', 'consecutive_failures', 'last_delivery_at', 'last_status', 'created_at', 'updated_at'], { url: 'sensitive', secret_sealed: 'sensitive', previous_sealed: 'sensitive' }),
      // Id-only marker on an attendees-only meeting that published minutes were attached to HR (#5914, ADR-0063): visible strictly to the recorder, owners and admins.
      minutes_hr_link: columns(['org_id', 'id', 'meeting_id', 'copy_id', 'created_by', 'created_at']),
      // The links to the published minutes for people outside the org (#4822): ids, times and a count; the token is kept only as a hash.
      minutes_link: columns(['org_id', 'id', 'meeting_id', 'token_sha256', 'expires_at', 'created_by', 'created_at', 'revoked_at', 'revoked_by', 'first_viewed_at', 'views']),
      // The minutes templates an org's owner or admin writes (#3578): a name and 1 to 8 sections (title, hint for Vy). Layout the org wrote, not personal data; the settings screen asks for no
      // names or personal details in a template. The meeting's own copy of one is on the meeting row.
      minutes_template: columns(['org_id', 'id', 'name', 'sections', 'archived_at', 'created_by', 'created_at', 'updated_at']),
      // The recorder's published second-language version of a meeting's minutes (#4777): read by the meeting's readers. The body (the reviewed translated text) is personal data.
      minutes_version: columns(['org_id', 'id', 'meeting_id', 'language', 'source_hash', 'published_by', 'source_run_id', 'published_at'], { body: 'pii' }),
      // Short-lived Vy daily briefing prep lines (#5080, ADR-0049): auto-expired at 36 hours, readable only in user and member_briefing contexts.
      morning_brief_lines: columns(['org_id', 'id', 'user_id', 'meeting_id', 'source_meeting_id', 'party_id', 'expires_at', 'created_at'], { lines: 'pii' }),
      // A member's own opt-in to the morning notice of the day's meetings (#3955, #5080): a time of day, their time zone, language, enabled, content mode, and Vy lines flag. One row per member, theirs alone; no title, name or text of a meeting is in it.
      morning_notice: columns(['org_id', 'id', 'user_id', 'send_minute', 'time_zone', 'language', 'enabled', 'content', 'vy_lines', 'created_at', 'updated_at']),
      // Links a published meeting to the manual calendar blocks its recorder added (#6239): ids and language code only, no title or item text.
      next_meeting_block: columns(['org_id', 'id', 'meeting_id', 'calendar_event_id', 'user_id', 'language', 'created_at']),
      // A member's own write-once dismissal of the first-use sample meeting (#6178): one row per member who removed it; no meeting text or contacts.
      sample_dismissal: columns(['org_id', 'id', 'user_id', 'dismissed_at']),
      // Short-lived 36h post-meeting AI summary email preview (#13619, ADR-0049): readable only in recorder user and sealed member_briefing contexts.
      summary_mail_preview: columns(
        ['org_id', 'id', 'meeting_id', 'run_id', 'recorder_user_id', 'language', 'include_internal_attendees', 'expires_at', 'created_at'],
        { summary: 'pii', decisions: 'pii', action_items: 'pii' },
      ),
      // Per-recorder opt-in to auto-email post-meeting summaries to internal org attendees (#13619): defaults OFF; one row per member, no meeting text.
      summary_mail_setting: columns(['org_id', 'id', 'user_id', 'send_to_internal_attendees', 'created_at', 'updated_at']),
      // A member's own opt-in to the alert when a tracked word comes up in a new meeting (#4873): one row per member, theirs alone, and the language of their mail; no word, meeting or text.
      tracker_alert: columns(['org_id', 'id', 'user_id', 'language', 'created_at']),
      // The words an org tracks across its meetings (#4818): a term an owner chose, plain text, like a glossary term; no meeting text.
      tracker_term: columns(['org_id', 'id', 'term', 'created_by', 'created_at']),
      // The transcript (#2578): what was said, who it is attributed to, when. Text and speaker label are personal data.
      transcript_segment: columns(
        ['org_id', 'id', 'meeting_id', 'start_seconds', 'end_seconds', 'stage', 'corrected', 'tainted', 'source_run_id', 'source', 'created_at', 'updated_at'],
        { speaker_label: 'pii', text: 'pii', search: 'pii' },
      ),
      // The machine translation of a meeting's summary (meetings integrations E1, #3184): private to the member who asked, tainted. The body (the translated text) is personal data.
      translation: columns(['org_id', 'id', 'meeting_id', 'member_user_id', 'kind', 'target_language', 'source_stage', 'source_hash', 'tainted', 'source_run_id', 'created_at'], { body: 'pii' }),
      // A member's own opt-in to the weekly notice of the week's meetings (#4967): a Monday time of day, their time zone and the language of the mail. One row per member, theirs alone; no title, name or text of a meeting is in it.
      weekly_notice: columns(['org_id', 'id', 'user_id', 'send_minute', 'time_zone', 'language', 'created_at', 'updated_at']),
    },
  },
  permissions: [],
  entities: [
    // A term of the org's glossary (#4043): the target of its update and remove commands.
    { type: 'meetings.glossary_term', table: 'glossary_term', legalEntityScoped: false, audit: 'command' },
    { type: 'meetings.meeting', table: 'meeting', legalEntityScoped: false, audit: 'command' },
    // A minutes template the org wrote (#3578): the target of its update and archive commands.
    { type: 'meetings.minutes_template', table: 'minutes_template', legalEntityScoped: false, audit: 'command' },
  ],
  ...MODULE_SCREENS.meetings,
});

export const MEETING = meetingsManifest.tables.ludy_meetings.meeting;

export const AUDIO_RETENTION_DAYS = 30;
export const TEXT_RETENTION_DAYS = 365;
export const VIDEO_RETENTION_DAYS = 7;
export const AUDIO_MAX_BYTES = 300 * 1024 * 1024;
export const VIDEO_MAX_BYTES = 2 * 1024 * 1024 * 1024;
// The version of the notice text lives in the contract (a client sends the version it showed); the current one is the default.
export { CONSENT_NOTICE_VERSION } from '@ludy/kernel-contract';
