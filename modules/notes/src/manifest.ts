// The notes module's manifest (plan §5.2, #1588, #1599; notes plan docs/plan/notes.md §3.4): the tables it owns and the
// class of every column. A migration that adds or drops a table or column of ludy_notes changes this list in the same
// PR; apps/kernel/test/manifest.db.test.ts checks it against the catalog. A column is internal unless the second
// argument of columns() classifies it. The title, body, tags (and a to-do's details and checklist) and their folded search words are a member's free text,
// which may name people, so pii: audit rows keep a marker for them (auditValue), never the text.
import { MODULE_SCREENS, columns, defineModule } from '@ludy/kernel-contract';

export const notesManifest = defineModule({
  id: 'notes',
  dependsOn: ['kernel'],
  tables: {
    ludy_notes: {
      attachment: columns(
        ['org_id', 'id', 'note_id', 'author_user_id', 'content_type', 'size_bytes', 'sha256', 'storage_key', 'extract_status', 'created_at'],
        { filename: 'pii', extracted_text: 'pii', search: 'pii' },
      ),
      attachment_blob_doomed: columns(['storage_key', 'queued_at', 'not_before', 'claimed_until', 'attempts']),
      link: columns(['org_id', 'id', 'note_id', 'todo_id', 'target_type', 'target_id', 'party_id', 'file_id', 'task_id', 'created_by', 'created_at']),
      note: columns(
        ['org_id', 'id', 'author_user_id', 'notebook_id', 'source_meeting_id', 'source_kind', 'visibility', 'editable_by_org', 'parent_note_id', 'last_edited_by', 'doc_kind', 'sop_status', 'review_due_on', 'verified_by', 'verified_at', 'verified_revision', 'verified_content_sha256', 'linked_note_ids', 'pinned', 'tainted', 'summary_run_ids', 'revision', 'created_at', 'updated_at', 'archived_at', 'deleted_at', 'actor_origin', 'ai_grant_id', 'ai_coworker', 'mcp_dedupe_key'],
        { title: 'pii', body: 'pii', tags: 'pii', search: 'pii', verified_signoff_note: 'pii' },
      ),
      // Review comments with @mentions on shared org notes (#8778, Wave 19B Slice 2): section_heading and body are free text, so pii.
      note_comment: columns(
        ['org_id', 'id', 'note_id', 'parent_comment_id', 'author_user_id', 'mentioned_user_ids', 'resolved_at', 'resolved_by', 'created_at', 'updated_at'],
        { section_heading: 'pii', body: 'pii' },
      ),
      // The metadata of a member's live notes for the member-bound MCP grant (#7656): a copy of the note's own columns kept by a trigger, never the body. Title and tags are free text, so pii.
      note_meta: columns(
        ['org_id', 'id', 'author_user_id', 'notebook_id', 'pinned', 'created_at', 'updated_at', 'archived_at'],
        { title: 'pii', tags: 'pii' },
      ),
      // Per-member SOP read-receipt acknowledgements on active shared org SOPs (#8778, Wave 19B Slice 2): internal IDs, revision, and timestamp only.
      note_read_ack: columns(['org_id', 'id', 'note_id', 'user_id', 'acknowledged_revision', 'acknowledged_at']),
      // Public read-only share-to-web capability links for shared org notes (#8344, Wave 17A Slice 2): SHA-256 token_hash only.
      note_share_link: columns(
        ['org_id', 'id', 'note_id', 'token_hash', 'require_otp', 'expires_at', 'revoked_at', 'created_by', 'created_at', 'updated_at'],
        { allowed_emails: 'contact' },
      ),
      // Definer-only short-lived hashed 6-digit email OTP challenges for OTP-gated shared note links (#8344, Wave 17A Slice 2).
      note_share_otp: columns(
        ['org_id', 'id', 'share_link_id', 'email_hash', 'ip_hash', 'otp_sha256', 'expires_at', 'attempts', 'verified_at', 'invalidated_at', 'created_at'],
        { email: 'contact' },
      ),
      // Quick note templates (#3562), private to their author or shared with the org.
      note_template: columns(
        ['org_id', 'id', 'author_user_id', 'visibility', 'revision', 'created_at', 'updated_at'],
        { name: 'pii', title: 'pii', body: 'pii', tags: 'pii' },
      ),
      // Rolling 20-snapshot version history of a note (#3562), inheriting its parent note's visibility.
      note_version: columns(
        ['org_id', 'id', 'note_id', 'author_user_id', 'revision', 'tainted', 'created_at'],
        { title: 'pii', body: 'pii', tags: 'pii' },
      ),
      // Notebooks and 2-level stacks (#3559), private to their author or shared with the org: name and stack_name are free text, so pii.
      notebook: columns(
        ['org_id', 'id', 'author_user_id', 'visibility', 'pinned', 'sort_key', 'revision', 'created_at', 'updated_at'],
        { name: 'pii', stack_name: 'pii' },
      ),
      // Public read-only multi-page Wiki capability links for shared org notebooks (#10619, Wave 34D Slice 1): SHA-256 token_hash only.
      notebook_share_link: columns(
        ['org_id', 'id', 'notebook_id', 'token_hash', 'require_otp', 'expires_at', 'revoked_at', 'created_by', 'created_at', 'updated_at'],
        { allowed_emails: 'contact' },
      ),
      // Definer-only short-lived hashed 6-digit email OTP challenges for OTP-gated shared Wiki links (#10619, Wave 34D Slice 1).
      notebook_share_otp: columns(
        ['org_id', 'id', 'share_link_id', 'email_hash', 'ip_hash', 'otp_sha256', 'expires_at', 'attempts', 'verified_at', 'invalidated_at', 'created_at'],
        { email: 'contact' },
      ),
      // Onboarding SOP pack member assignments (#10619, Wave 34D Slice 1): internal IDs, due date, and timestamps only.
      sop_onboarding_assignment: columns(['org_id', 'id', 'pack_id', 'assignee_user_id', 'assigned_by', 'due_on', 'created_at', 'updated_at']),
      // Onboarding SOP pack headers (#10619, Wave 34D Slice 1): title, description, and role_label are free text, so pii.
      sop_onboarding_pack: columns(
        ['org_id', 'id', 'active', 'created_by', 'updated_by', 'created_at', 'updated_at'],
        { title: 'pii', description: 'pii', role_label: 'pii' },
      ),
      // Onboarding SOP pack items (#10619, Wave 34D Slice 1): internal IDs, position, required flag, and timestamps only.
      sop_onboarding_pack_item: columns(['org_id', 'id', 'pack_id', 'note_id', 'position', 'required', 'created_at', 'updated_at']),
      // A member's own to-do (#1673), always private: its title, details and checklist steps are free text, so pii.
      todo: columns(
        [
          'org_id', 'id', 'owner_user_id', 'status', 'priority', 'due_on', 'due_at', 'deadline_date', 'time_zone', 'remind_at', 'reminded_at', 'list_id', 'section_id', 'duration_minutes', 'calendar_event_id', 'sort_key', 'source_note_id', 'source_meeting_id', 'source_action_item_id', 'source_run_id', 'source_run_seq', 'task_id', 'tainted',
          'recurrence', 'series_id', 'revision', 'created_at', 'updated_at', 'done_at', 'deleted_at',
        ],
        { title: 'pii', details: 'pii', checklist: 'pii', tags: 'pii', search: 'pii' },
      ),
      // Per-member revocable personal to-do ICS feed (#6752, ADR-0067): SHA-256 token hash only.
      todo_feed: columns(['org_id', 'id', 'owner_user_id', 'token_sha256', 'include_titles', 'revoked_at', 'created_at', 'updated_at']),
      // Author-only saved smart filters on My Work (#8350, ADR-0037): name and criteria free text are private to the owner, so pii.
      todo_filter: columns(
        ['org_id', 'id', 'owner_user_id', 'icon', 'color', 'pinned', 'sort_order', 'revision', 'created_at', 'updated_at'],
        { name: 'pii', criteria: 'pii' },
      ),
      // A member's own to-do list (#3558), always private: its name and section names are free text, so pii.
      todo_list: columns(
        ['org_id', 'id', 'owner_user_id', 'color', 'sort_key', 'revision', 'created_at', 'updated_at', 'deleted_at'],
        { name: 'pii', sections: 'pii' },
      ),
    },
  },
  // It owns no permission: access comes from the base role (owners, admins and members write notes), and who reads a
  // note is the database's row policies (ADR-0037).
  permissions: [],
  // Its entities (#1656): the note, the to-do and the to-do list, which every command names as its audit target.
  entities: [
    { type: 'notes.attachment', table: 'attachment', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.comment', table: 'note_comment', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.note', table: 'note', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.notebook', table: 'notebook', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.notebook_share_link', table: 'notebook_share_link', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.read_ack', table: 'note_read_ack', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.share_link', table: 'note_share_link', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.sop_onboarding_assignment', table: 'sop_onboarding_assignment', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.sop_onboarding_pack', table: 'sop_onboarding_pack', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.template', table: 'note_template', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.todo', table: 'todo', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.todo_filter', table: 'todo_filter', legalEntityScoped: false, audit: 'command' },
    { type: 'notes.todo_list', table: 'todo_list', legalEntityScoped: false, audit: 'command' },
  ],
  // Its screens in the app and its menu items (#1652), kept with the other modules' in @ludy/kernel-contract.
  ...MODULE_SCREENS.notes,
});
