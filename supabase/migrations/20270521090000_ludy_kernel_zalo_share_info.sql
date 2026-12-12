-- SPDX-License-Identifier: AGPL-3.0-only
-- Zalo OA share-info card and Decree 13 consent record (#8183, owner decision 2026-12-12):
--   1. ludy_kernel.contact_share_consent: Decree 13 consent proof (source = 'zalo_share_info', timestamp,
--      channel_connection_id, exact purpose_text shown) plus any pending phone/name/address suggestion when the
--      linked contact already has a different phone (never silently overwritten). Inserted by system context alone
--      (verified Zalo OA webhook intake); read, updated (pending phone resolution), and deleted (erasure) through
--      its conversation under conversation_access.
--   2. Nullable owner-editable title & subtitle columns on ludy_kernel.conversation_setting (never AI text).
--   3. Nullable template_kind column on ludy_kernel.conversation_message ('zalo_share_info') so outbound share-info
--      cards reuse QUEUES.conversationsReply without adding a queue or sending free-form text.
--   4. engage.contact_shared wake event catalog entry (conversation_id, party_id, on; zero PII).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_kernel.contact_share_consent (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  conversation_id uuid NOT NULL,
  identity_id uuid NOT NULL,
  channel_connection_id uuid NOT NULL,
  party_id uuid,
  source text NOT NULL CHECK (source IN ('zalo_share_info')),
  event_key text NOT NULL CHECK (pg_catalog.char_length(event_key) BETWEEN 1 AND 300),
  purpose_text text NOT NULL CHECK (pg_catalog.char_length(purpose_text) BETWEEN 1 AND 300),
  shared_at timestamptz NOT NULL,
  shared_fields text[] NOT NULL DEFAULT ARRAY[]::text[]
    CHECK (shared_fields <@ ARRAY['name', 'phone', 'address']::text[]),
  pending_phone text CHECK (pending_phone IS NULL OR pg_catalog.char_length(pending_phone) BETWEEN 1 AND 40),
  pending_name text CHECK (pending_name IS NULL OR pg_catalog.char_length(pending_name) BETWEEN 1 AND 300),
  pending_address text CHECK (pending_address IS NULL OR pg_catalog.char_length(pending_address) BETWEEN 1 AND 500),
  pending_phone_status text NOT NULL DEFAULT 'none'
    CHECK (pending_phone_status IN ('none', 'pending', 'accepted', 'dismissed')),
  pending_resolved_by uuid,
  pending_resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, channel_connection_id, event_key),
  FOREIGN KEY (org_id, conversation_id) REFERENCES ludy_kernel.conversation (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, identity_id) REFERENCES ludy_kernel.conversation_identity (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, channel_connection_id) REFERENCES ludy_kernel.channel_connection (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE SET NULL (party_id)
);

CREATE INDEX IF NOT EXISTS contact_share_consent_conversation_idx
  ON ludy_kernel.contact_share_consent (org_id, conversation_id, shared_at DESC);

CREATE INDEX IF NOT EXISTS contact_share_consent_identity_idx
  ON ludy_kernel.contact_share_consent (org_id, identity_id);

CREATE INDEX IF NOT EXISTS contact_share_consent_party_idx
  ON ludy_kernel.contact_share_consent (org_id, party_id)
  WHERE party_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS contact_share_consent_shared_at_idx
  ON ludy_kernel.contact_share_consent (org_id, shared_at DESC, id DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.contact_share_consent');

DROP POLICY IF EXISTS contact_share_consent_scope ON ludy_kernel.contact_share_consent;
CREATE POLICY contact_share_consent_scope ON ludy_kernel.contact_share_consent AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (EXISTS (
    SELECT 1 FROM ludy_kernel.conversation c
    WHERE c.org_id = contact_share_consent.org_id
      AND c.id = contact_share_consent.conversation_id
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM ludy_kernel.conversation c
    WHERE c.org_id = contact_share_consent.org_id
      AND c.id = contact_share_consent.conversation_id
      AND ludy_kernel.conversation_access(c.kind, c.channel_connection_id, true)
  ));

-- Only verified webhook intake in the system context may insert a Decree 13 consent record; user sessions never forge one.
DROP POLICY IF EXISTS contact_share_consent_insert_system ON ludy_kernel.contact_share_consent;
CREATE POLICY contact_share_consent_insert_system ON ludy_kernel.contact_share_consent AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system');

-- Deleting a Decree 13 consent record is restricted to system, owner, or admin (erasure and retention), matching conversation_note_delete.
DROP POLICY IF EXISTS contact_share_consent_delete ON ludy_kernel.contact_share_consent;
CREATE POLICY contact_share_consent_delete ON ludy_kernel.contact_share_consent AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = contact_share_consent.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    ));

REVOKE UPDATE ON ludy_kernel.contact_share_consent FROM ludy_tenant;
GRANT UPDATE (
  party_id,
  pending_phone,
  pending_name,
  pending_address,
  pending_phone_status,
  pending_resolved_by,
  pending_resolved_at,
  updated_at
) ON ludy_kernel.contact_share_consent TO ludy_tenant;

ALTER TABLE ludy_kernel.conversation_setting
  ADD COLUMN IF NOT EXISTS zalo_share_info_title text
    CHECK (zalo_share_info_title IS NULL OR pg_catalog.char_length(zalo_share_info_title) BETWEEN 1 AND 100),
  ADD COLUMN IF NOT EXISTS zalo_share_info_subtitle text
    CHECK (zalo_share_info_subtitle IS NULL OR pg_catalog.char_length(zalo_share_info_subtitle) BETWEEN 1 AND 300);

GRANT UPDATE (zalo_share_info_title, zalo_share_info_subtitle) ON ludy_kernel.conversation_setting TO ludy_tenant;

ALTER TABLE ludy_kernel.conversation_message
  ADD COLUMN IF NOT EXISTS template_kind text
    CHECK (template_kind IS NULL OR template_kind IN ('zalo_share_info'));

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.contact_shared', 'ludy.engage.write',
   '{"conversation_id": "id", "party_id": "id", "on": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
