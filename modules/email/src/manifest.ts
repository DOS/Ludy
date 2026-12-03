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
      // The sealed DKIM private key of a domain: definer-only machinery (dkim_key_put), no grant to any login role.
      dkim_key: columns(['org_id', 'id', 'sender_domain_id', 'key_id', 'sealed_at'], { envelope: 'sensitive' }),
      // A domain an org sends from and what the last DNS check found. verify_token is the value of the proof-of-control TXT record, published in
      // DNS by design, so internal.
      sender_domain: columns([
        'org_id', 'id', 'domain', 'status', 'verify_token', 'dkim_selector', 'dkim_public_key', 'txt_ok', 'spf_ok', 'dkim_ok', 'dmarc_present', 'check_error',
        'held_elsewhere', 'verified_at', 'failing_since', 'unavailable_since', 'checked_at', 'check_requested_at', 'next_check_at', 'created_by', 'created_at', 'updated_at',
      ]),
      template: columns([
        'org_id', 'id', 'kind', 'slot', 'locale', 'name', 'subject', 'preheader', 'blocks',
        'published_version', 'archived_at', 'created_by', 'created_at', 'updated_at',
      ]),
      template_version: columns([
        'org_id', 'id', 'template_id', 'version', 'subject', 'preheader', 'blocks',
        'text_body', 'content_sha256', 'published_by', 'published_at',
      ]),
    },
  },
  // It owns no permission: owners and admins add, check and remove domains by their base role.
  permissions: [],
  entities: [
    { type: 'email.sender_domain', table: 'sender_domain', legalEntityScoped: false, audit: 'command' },
    { type: 'email.template', table: 'template', legalEntityScoped: false, audit: 'command' },
  ],
  // Its screens in the app and its menu items, kept with the other modules' in @ludy/kernel-contract.
  ...MODULE_SCREENS.email,
});
