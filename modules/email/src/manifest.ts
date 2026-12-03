// SPDX-License-Identifier: AGPL-3.0-only
// The email module's manifest (plan §5.2; email plan docs/plan/email.md section 3.1): the tables it owns and the class of every
// column. A migration that adds or drops a table or column of ludy_email changes this list in the same PR;
// apps/kernel/test/manifest.db.test.ts checks it against the catalog. The module stores no personal data: a domain name is the
// org's business, and the DKIM public key is public by design.
import { MODULE_SCREENS, columns, defineModule } from '@ludy/kernel-contract';

export const emailManifest = defineModule({
  id: 'email',
  dependsOn: ['kernel'],
  tables: {
    ludy_email: {
      // Append-only consent ledger (email plan section 3.6, ADR-0034): non-PII contact_point_id, bounded source origin tag, and legal consent text version / metadata hash.
      consent_event: columns(['org_id', 'id', 'contact_point_id', 'topic_id', 'action', 'basis', 'source', 'evidence', 'occurred_at', 'created_at']),
      // The sealed DKIM private key of a domain: definer-only machinery (dkim_key_put), no grant to any login role.
      dkim_key: columns(['org_id', 'id', 'sender_domain_id', 'key_id', 'sealed_at'], { envelope: 'sensitive' }),
      // Single-use SHA-256 hashes of pending double opt-in confirmation tokens: definer-only machinery (signup_form_* and opt_in_token_put), never raw tokens.
      opt_in_token: columns(['org_id', 'id', 'contact_point_id', 'topic_id', 'token_sha256', 'source', 'consent_text_version', 'expires_at', 'consumed_at', 'created_at']),
      // A domain an org sends from and what the last DNS check found. verify_token is the value of the proof-of-control TXT record, published in
      // DNS by design, so internal.
      sender_domain: columns([
        'org_id', 'id', 'domain', 'status', 'verify_token', 'dkim_selector', 'dkim_public_key', 'txt_ok', 'spf_ok', 'dkim_ok', 'dmarc_present', 'check_error',
        'held_elsewhere', 'verified_at', 'failing_since', 'unavailable_since', 'checked_at', 'check_requested_at', 'next_check_at', 'created_by', 'created_at', 'updated_at',
      ]),
      // Hosted email signup forms served orglessly at /-/f/<slug>.
      signup_form: columns(['org_id', 'id', 'slug', 'title', 'description', 'topic_id', 'consent_text', 'consent_text_version', 'double_opt_in', 'enabled', 'created_by', 'created_at', 'updated_at']),
      // Derived current subscription status per (contact_point, topic), pointing to latest consent_event, plus mutable PDPL-erasable operator_note.
      subscription: columns(['org_id', 'id', 'contact_point_id', 'topic_id', 'status', 'latest_event_id', 'created_at', 'updated_at'], { operator_note: 'pii' }),
      template: columns([
        'org_id', 'id', 'kind', 'slot', 'locale', 'name', 'subject', 'preheader', 'blocks',
        'published_version', 'archived_at', 'created_by', 'created_at', 'updated_at',
      ]),
      template_version: columns([
        'org_id', 'id', 'template_id', 'version', 'subject', 'preheader', 'blocks',
        'text_body', 'content_sha256', 'published_by', 'published_at',
      ]),
      // Marketing consent topics shown in forms and preference center.
      topic: columns(['org_id', 'id', 'name', 'preference_text', 'is_default', 'archived_at', 'created_by', 'created_at', 'updated_at']),
      // Revocation tombstones for signed Email E6 unsubscribe tokens: definer-only machinery, SHA-256 hash only.
      unsubscribe_revocation: columns(
        ['org_id', 'id', 'contact_point_id', 'mail_id', 'reason', 'revoked_by', 'revoked_at', 'created_at'],
        { token_sha256: 'sensitive' },
      ),
    },
  },
  // It owns no permission: owners and admins manage domains, templates, topics, and forms; members manage contacts and imports.
  permissions: [],
  // consent_event is append-only under a purge-aware row trigger (org_purge deletes closing orgs), not reject_mutation,
  // which is what audit: append_only stands for in manifest.db.test.ts.
  entities: [
    { type: 'email.consent_event', table: 'consent_event', legalEntityScoped: false, audit: 'command' },
    { type: 'email.sender_domain', table: 'sender_domain', legalEntityScoped: false, audit: 'command' },
    { type: 'email.signup_form', table: 'signup_form', legalEntityScoped: false, audit: 'command' },
    { type: 'email.subscription', table: 'subscription', legalEntityScoped: false, audit: 'command' },
    { type: 'email.template', table: 'template', legalEntityScoped: false, audit: 'command' },
    { type: 'email.topic', table: 'topic', legalEntityScoped: false, audit: 'command' },
  ],
  // Its screens in the app and its menu items, kept with the other modules' in @ludy/kernel-contract.
  ...MODULE_SCREENS.email,
});
