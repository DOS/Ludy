-- SPDX-License-Identifier: AGPL-3.0-only
-- CRM Wave J4 (#13111): 2-Way Sales Rep Mailbox Sync for Gmail and Microsoft 365 into Contact and Deal Timelines.
--
-- Tables:
--   ludy_crm.rep_mailbox_connection  per-member Gmail/Outlook OAuth mailbox link, privacy excluded domains, default
--                                    visibility ('shared_with_crm' | 'private_to_rep'), delta sync cursor, status, and
--                                    local sandbox_mode flag. Own-member + system RLS; closed to member_vy.
--   ludy_crm.rep_mailbox_credential  broker-sealed OAuth access/refresh tokens (bytea envelope). Definer-only
--                                    machinery; zero grants to ludy_tenant, ludy_app, or ludy_worker.
--   ludy_crm.rep_mailbox_message     synced Contact/Deal-matched email messages (HTML sanitized to plain text) and
--                                    outbound CRM replies queued for sending. Visibility-scoped RLS; closed to
--                                    member_vy and agent contexts.
--   ludy_crm.rep_mailbox_proposal    Dy next-step / commitment / deal-stage proposals extracted from synced threads.
--                                    Tainted AI proposals requiring human approval; visibility-scoped RLS; closed to
--                                    member_vy and agent contexts.
--
-- Definers:
--   ludy_app:    rep_mailbox_oauth_begin, rep_mailbox_oauth_consume, rep_mailbox_credential_put,
--                rep_mailbox_credential_drop.
--   ludy_worker: rep_mailbox_credential_get, rep_mailbox_sync_due, rep_mailbox_orphans_due,
--                rep_mailbox_expired_pending_due, rep_mailbox_stale_sending_due (plus put/drop).
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_crm.rep_mailbox_connection
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.rep_mailbox_connection (
  -- migration-lint: cross-module #13111 tenant root foreign key on rep_mailbox_connection
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  -- The org member who connected their own mailbox. Not a foreign key, matching calendar_connection.user_id:
  -- rep_mailbox_credential_get and rep_mailbox_orphans_due verify active editor membership.
  member_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('gmail', 'outlook')),
  -- Lowercased mailbox email address reported by the OAuth provider (or sandbox profile).
  mailbox_email text NOT NULL CHECK (pg_catalog.length(mailbox_email) BETWEEN 3 AND 254),
  display_name text NOT NULL CHECK (pg_catalog.length(display_name) BETWEEN 1 AND 200),
  scopes text[] NOT NULL DEFAULT '{}' CHECK (pg_catalog.cardinality(scopes) <= 20),
  -- JSON array of lowercased excluded domains (e.g. "hr.company.vn") or email addresses dropped before storage.
  excluded_domains jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (pg_catalog.jsonb_typeof(excluded_domains) = 'array' AND pg_catalog.jsonb_array_length(excluded_domains) <= 200),
  default_visibility text NOT NULL DEFAULT 'shared_with_crm'
    CHECK (default_visibility IN ('shared_with_crm', 'private_to_rep')),
  -- Provider incremental sync cursor (Gmail historyId or Microsoft Graph deltaLink).
  sync_cursor text CHECK (sync_cursor IS NULL OR pg_catalog.length(sync_cursor) <= 4096),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'expired', 'disconnecting')),
  status_reason text CHECK (status_reason IS NULL OR pg_catalog.length(status_reason) <= 500),
  -- Local docker compose / test sandbox mode when live OAuth provider credentials are absent.
  sandbox_mode boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  last_synced_at timestamptz,
  connected_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS rep_mailbox_connection_member_provider_email_uq
  ON ludy_crm.rep_mailbox_connection (org_id, member_id, provider, mailbox_email);
CREATE INDEX IF NOT EXISTS rep_mailbox_connection_member_idx
  ON ludy_crm.rep_mailbox_connection (org_id, member_id, status);

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.rep_mailbox_connection');
REVOKE UPDATE ON ludy_crm.rep_mailbox_connection FROM ludy_tenant;
GRANT UPDATE (display_name, scopes, excluded_domains, default_visibility, sync_cursor, status, status_reason, sandbox_mode, expires_at, last_synced_at, connected_at, updated_at)
  ON ludy_crm.rep_mailbox_connection TO ludy_tenant;

DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_crm.rep_mailbox_connection;
CREATE POLICY mcp_sealed_closed ON ludy_crm.rep_mailbox_connection AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_crm.rep_mailbox_connection;
CREATE POLICY member_vy_sealed_closed ON ludy_crm.rep_mailbox_connection AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

DROP POLICY IF EXISTS own_rep_mailbox_connection ON ludy_crm.rep_mailbox_connection;
-- migration-lint: cross-module #13111 own_rep_mailbox_connection requires active editor role in ludy_kernel.tenant_member
CREATE POLICY own_rep_mailbox_connection ON ludy_crm.rep_mailbox_connection AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (
      member_id = (SELECT ludy_kernel.ctx_user_id())
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = rep_mailbox_connection.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
    OR ((SELECT ludy_kernel.ctx_user_id()) IS NULL AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL)
  )
  WITH CHECK (
    (
      member_id = (SELECT ludy_kernel.ctx_user_id())
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = rep_mailbox_connection.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
    OR ((SELECT ludy_kernel.ctx_user_id()) IS NULL AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL)
  );

-- ============================================================================
-- 2. ludy_crm.rep_mailbox_credential (definer-only sealed token vault)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.rep_mailbox_credential (
  org_id uuid NOT NULL,
  -- Same id as rep_mailbox_connection: one sealed credential envelope per connection.
  id uuid NOT NULL,
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  envelope bytea NOT NULL CHECK (pg_catalog.octet_length(envelope) BETWEEN 1 AND 65536),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  sealed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT rep_mailbox_credential_connection_fk FOREIGN KEY (org_id, id)
    REFERENCES ludy_crm.rep_mailbox_connection (org_id, id) ON DELETE CASCADE
);

ALTER TABLE ludy_crm.rep_mailbox_credential ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ludy_crm.rep_mailbox_credential FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker;
SELECT ludy_kernel.agent_write_guard_install('ludy_crm.rep_mailbox_credential');

-- ============================================================================
-- 3. ludy_crm.rep_mailbox_message
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.rep_mailbox_message (
  -- migration-lint: cross-module #13111 tenant root foreign key on rep_mailbox_message
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  -- Nullable so disconnecting a mailbox or removing a rep preserves already-synced CRM customer history.
  connection_id uuid,
  member_id uuid NOT NULL,
  provider_message_id text NOT NULL CHECK (pg_catalog.length(provider_message_id) BETWEEN 1 AND 256),
  reply_to_provider_message_id text CHECK (reply_to_provider_message_id IS NULL OR pg_catalog.length(reply_to_provider_message_id) BETWEEN 1 AND 256),
  thread_id text NOT NULL CHECK (pg_catalog.length(thread_id) BETWEEN 1 AND 256),
  contact_id uuid NOT NULL,
  deal_id uuid,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  from_email text NOT NULL CHECK (pg_catalog.length(from_email) BETWEEN 3 AND 254),
  to_emails text[] NOT NULL DEFAULT '{}' CHECK (pg_catalog.cardinality(to_emails) <= 50),
  subject text NOT NULL DEFAULT '' CHECK (pg_catalog.length(subject) <= 500),
  snippet text NOT NULL DEFAULT '' CHECK (pg_catalog.length(snippet) <= 600),
  -- Sanitized plain-text body (HTML stripped before persistence; zero raw HTML stored).
  body_text text NOT NULL DEFAULT '' CHECK (pg_catalog.length(body_text) <= 20000),
  sent_at timestamptz NOT NULL,
  visibility text NOT NULL DEFAULT 'shared_with_crm'
    CHECK (visibility IN ('shared_with_crm', 'private_to_rep')),
  delivery_status text NOT NULL DEFAULT 'synced'
    CHECK (delivery_status IN ('synced', 'pending_send', 'sending', 'sent', 'send_failed')),
  send_error text CHECK (send_error IS NULL OR pg_catalog.length(send_error) <= 500),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT rep_mailbox_message_connection_fk FOREIGN KEY (org_id, connection_id)
    REFERENCES ludy_crm.rep_mailbox_connection (org_id, id) ON DELETE SET NULL (connection_id),
  -- migration-lint: cross-module #13111 matched CRM contact foreign key on ludy_kernel.party
  CONSTRAINT rep_mailbox_message_contact_fk FOREIGN KEY (org_id, contact_id)
    REFERENCES ludy_kernel.party (org_id, id) ON DELETE CASCADE,
  CONSTRAINT rep_mailbox_message_deal_fk FOREIGN KEY (org_id, deal_id)
    REFERENCES ludy_crm.deal (org_id, id) ON DELETE SET NULL (deal_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS rep_mailbox_message_provider_uq
  ON ludy_crm.rep_mailbox_message (org_id, member_id, provider_message_id);
CREATE INDEX IF NOT EXISTS rep_mailbox_message_contact_idx
  ON ludy_crm.rep_mailbox_message (org_id, contact_id, sent_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS rep_mailbox_message_deal_idx
  ON ludy_crm.rep_mailbox_message (org_id, deal_id, sent_at DESC, id DESC)
  WHERE deal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS rep_mailbox_message_connection_idx
  ON ludy_crm.rep_mailbox_message (org_id, connection_id)
  WHERE connection_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS rep_mailbox_message_pending_send_idx
  ON ludy_crm.rep_mailbox_message (org_id, connection_id, created_at ASC)
  WHERE delivery_status = 'pending_send';
CREATE INDEX IF NOT EXISTS rep_mailbox_message_pending_age_idx
  ON ludy_crm.rep_mailbox_message (created_at ASC, org_id, id)
  WHERE delivery_status = 'pending_send';
CREATE INDEX IF NOT EXISTS rep_mailbox_message_sending_stale_idx
  ON ludy_crm.rep_mailbox_message (updated_at ASC, org_id, id)
  WHERE delivery_status = 'sending';
CREATE INDEX IF NOT EXISTS rep_mailbox_message_private_thread_idx
  ON ludy_crm.rep_mailbox_message (org_id, member_id, thread_id)
  WHERE visibility = 'private_to_rep';
CREATE INDEX IF NOT EXISTS rep_mailbox_message_unresolved_outbound_idx
  ON ludy_crm.rep_mailbox_message (org_id, member_id, connection_id, created_at ASC)
  WHERE direction = 'outbound' AND delivery_status IN ('sending', 'send_failed');

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.rep_mailbox_message');
REVOKE UPDATE ON ludy_crm.rep_mailbox_message FROM ludy_tenant;
GRANT UPDATE (deal_id, visibility, delivery_status, send_error, provider_message_id, thread_id, from_email, to_emails, subject, snippet, body_text, updated_at)
  ON ludy_crm.rep_mailbox_message TO ludy_tenant;

DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_crm.rep_mailbox_message;
CREATE POLICY mcp_sealed_closed ON ludy_crm.rep_mailbox_message AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_crm.rep_mailbox_message;
CREATE POLICY member_vy_sealed_closed ON ludy_crm.rep_mailbox_message AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

DROP POLICY IF EXISTS rep_mailbox_message_visibility ON ludy_crm.rep_mailbox_message;
-- migration-lint: cross-module #13111 rep_mailbox_message_visibility blocks viewers and requires editor/owner role in ludy_kernel.tenant_member
CREATE POLICY rep_mailbox_message_visibility ON ludy_crm.rep_mailbox_message AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (
      (visibility = 'shared_with_crm' OR member_id = (SELECT ludy_kernel.ctx_user_id()))
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = rep_mailbox_message.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
    OR ((SELECT ludy_kernel.ctx_user_id()) IS NULL AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL)
  )
  WITH CHECK (
    (
      visibility = 'shared_with_crm'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = rep_mailbox_message.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
    OR (
      member_id = (SELECT ludy_kernel.ctx_user_id())
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = rep_mailbox_message.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
    OR ((SELECT ludy_kernel.ctx_user_id()) IS NULL AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL)
  );

-- ============================================================================
-- 4. ludy_crm.rep_mailbox_proposal
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.rep_mailbox_proposal (
  -- migration-lint: cross-module #13111 tenant root foreign key on rep_mailbox_proposal
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  message_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  deal_id uuid,
  member_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'shared_with_crm'
    CHECK (visibility IN ('shared_with_crm', 'private_to_rep')),
  kind text NOT NULL CHECK (kind IN ('follow_up_task', 'deal_stage_change', 'commitment')),
  summary text NOT NULL CHECK (pg_catalog.length(summary) BETWEEN 1 AND 600),
  proposed_task_title text CHECK (proposed_task_title IS NULL OR pg_catalog.length(proposed_task_title) <= 240),
  proposed_due_date date,
  proposed_stage_id uuid,
  confidence text NOT NULL DEFAULT 'medium' CHECK (confidence IN ('low', 'medium', 'high')),
  tainted boolean NOT NULL DEFAULT true,
  actor_origin text NOT NULL DEFAULT 'ai' CHECK (actor_origin IN ('ai', 'system')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed')),
  decided_by uuid,
  decided_at timestamptz,
  applied_task_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT rep_mailbox_proposal_message_fk FOREIGN KEY (org_id, message_id)
    REFERENCES ludy_crm.rep_mailbox_message (org_id, id) ON DELETE CASCADE,
  -- migration-lint: cross-module #13111 matched CRM contact foreign key on ludy_kernel.party
  CONSTRAINT rep_mailbox_proposal_contact_fk FOREIGN KEY (org_id, contact_id)
    REFERENCES ludy_kernel.party (org_id, id) ON DELETE CASCADE,
  CONSTRAINT rep_mailbox_proposal_deal_fk FOREIGN KEY (org_id, deal_id)
    REFERENCES ludy_crm.deal (org_id, id) ON DELETE SET NULL (deal_id),
  CONSTRAINT rep_mailbox_proposal_stage_fk FOREIGN KEY (org_id, proposed_stage_id)
    REFERENCES ludy_crm.pipeline_stage (org_id, id) ON DELETE SET NULL (proposed_stage_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS rep_mailbox_proposal_message_kind_uq
  ON ludy_crm.rep_mailbox_proposal (org_id, message_id, kind);
CREATE INDEX IF NOT EXISTS rep_mailbox_proposal_contact_idx
  ON ludy_crm.rep_mailbox_proposal (org_id, contact_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS rep_mailbox_proposal_deal_idx
  ON ludy_crm.rep_mailbox_proposal (org_id, deal_id, status, created_at DESC)
  WHERE deal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS rep_mailbox_proposal_stage_idx
  ON ludy_crm.rep_mailbox_proposal (org_id, proposed_stage_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.rep_mailbox_proposal');
REVOKE UPDATE ON ludy_crm.rep_mailbox_proposal FROM ludy_tenant;
GRANT UPDATE (visibility, summary, proposed_task_title, proposed_due_date, proposed_stage_id, confidence, status, decided_by, decided_at, applied_task_id, updated_at)
  ON ludy_crm.rep_mailbox_proposal TO ludy_tenant;

DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_crm.rep_mailbox_proposal;
CREATE POLICY mcp_sealed_closed ON ludy_crm.rep_mailbox_proposal AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_crm.rep_mailbox_proposal;
CREATE POLICY member_vy_sealed_closed ON ludy_crm.rep_mailbox_proposal AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

DROP POLICY IF EXISTS rep_mailbox_proposal_visibility ON ludy_crm.rep_mailbox_proposal;
-- migration-lint: cross-module #13111 rep_mailbox_proposal_visibility blocks viewers and verifies editor role in ludy_kernel.tenant_member
CREATE POLICY rep_mailbox_proposal_visibility ON ludy_crm.rep_mailbox_proposal AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (
      (visibility = 'shared_with_crm' OR member_id = (SELECT ludy_kernel.ctx_user_id()))
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = rep_mailbox_proposal.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
    OR ((SELECT ludy_kernel.ctx_user_id()) IS NULL AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL)
  )
  WITH CHECK (
    (
      (visibility = 'shared_with_crm' OR member_id = (SELECT ludy_kernel.ctx_user_id()))
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = rep_mailbox_proposal.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
    OR ((SELECT ludy_kernel.ctx_user_id()) IS NULL AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL)
  );

-- ============================================================================
-- 5. OAuth state and sealed credential definers
-- ============================================================================

-- Starts a PKCE-mandatory sales rep mailbox OAuth connect attempt in ludy_kernel.oauth_state.
-- migration-lint: cross-module #13111 rep_mailbox_oauth_begin inserts into definer-only ludy_kernel.oauth_state after checking ludy_kernel.tenant, tenant_member, and user_account
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_oauth_begin(
  p_provider text,
  p_state_hash text,
  p_code_verifier text,
  p_ttl_seconds integer
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_id uuid;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = v_org AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')
  ) THEN
    RAISE EXCEPTION 'OAUTH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE m.org_id = v_org AND m.user_id = v_user
      AND m.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'OAUTH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('rep_mailbox_gmail', 'rep_mailbox_outlook')
     OR p_state_hash IS NULL OR p_state_hash !~ '^sha256:[0-9a-f]{64}$'
     OR p_code_verifier IS NULL OR p_code_verifier !~ '^[A-Za-z0-9._~-]{43,128}$'
     OR p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 60 AND 900 THEN
    RAISE EXCEPTION 'OAUTH_INVALID' USING ERRCODE = '22023';
  END IF;
  DELETE FROM ludy_kernel.oauth_state s
  WHERE s.org_id = v_org AND s.created_at < pg_catalog.now() - interval '1 day';
  IF (SELECT pg_catalog.count(*) FROM ludy_kernel.oauth_state s
      WHERE s.org_id = v_org AND s.user_id = v_user AND s.consumed_at IS NULL AND s.expires_at > pg_catalog.now()
        AND s.created_at > pg_catalog.now() - interval '2 minutes') >= 20 THEN
    RAISE EXCEPTION 'OAUTH_TOO_MANY' USING ERRCODE = '54000';
  END IF;
  INSERT INTO ludy_kernel.oauth_state (org_id, user_id, provider, state_hash, code_verifier, expires_at)
  VALUES (v_org, v_user, p_provider, p_state_hash, p_code_verifier, pg_catalog.now() + pg_catalog.make_interval(secs => p_ttl_seconds))
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- Consumes a sales rep mailbox OAuth attempt exactly once, bound to (org, user, provider), and wipes code_verifier.
-- migration-lint: cross-module #13111 rep_mailbox_oauth_consume updates definer-only ludy_kernel.oauth_state after checking ludy_kernel.tenant, tenant_member, and user_account
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_oauth_consume(
  p_provider text,
  p_state_hash text
)
RETURNS TABLE (code_verifier text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_row ludy_kernel.oauth_state%ROWTYPE;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = v_org AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')
  ) THEN
    RAISE EXCEPTION 'OAUTH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE m.org_id = v_org AND m.user_id = v_user
      AND m.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'OAUTH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('rep_mailbox_gmail', 'rep_mailbox_outlook') THEN
    RAISE EXCEPTION 'OAUTH_STATE_INVALID' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_row FROM ludy_kernel.oauth_state s
  WHERE s.state_hash = p_state_hash AND s.org_id = v_org AND s.user_id = v_user AND s.provider = p_provider
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'OAUTH_STATE_INVALID' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'OAUTH_STATE_USED' USING ERRCODE = '55000';
  END IF;
  IF v_row.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'OAUTH_STATE_EXPIRED' USING ERRCODE = '55000';
  END IF;
  UPDATE ludy_kernel.oauth_state s
  SET consumed_at = pg_catalog.now(), code_verifier = NULL
  WHERE s.org_id = v_row.org_id AND s.id = v_row.id;
  RETURN QUERY SELECT v_row.code_verifier;
END $$;

-- Seals or replaces a rep mailbox credential envelope; allowed only for the connection's active editor owner (with CRM enabled) or system context.
-- migration-lint: cross-module #13111 rep_mailbox_credential_put verifies active tenant, CRM app, and active editor role in ludy_kernel.tenant, tenant_member, and user_account
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_credential_put(
  p_connection_id uuid,
  p_key_id text,
  p_envelope bytea
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_owner uuid;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT c.member_id INTO v_owner
  FROM ludy_crm.rep_mailbox_connection c
  WHERE c.org_id = v_org AND c.id = p_connection_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REP_MAILBOX_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_actor_type IS DISTINCT FROM 'system' AND NOT (
    v_actor_type = 'user'
    AND v_user = v_owner
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant t
      WHERE t.org_id = v_org AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = v_org AND m.user_id = v_user
        AND m.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'REP_MAILBOX_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  INSERT INTO ludy_crm.rep_mailbox_credential AS k (org_id, id, key_id, envelope)
  VALUES (v_org, p_connection_id, p_key_id, p_envelope)
  ON CONFLICT (org_id, id) DO UPDATE
    SET key_id = EXCLUDED.key_id, envelope = EXCLUDED.envelope, sealed_at = pg_catalog.now();
END $$;

-- Deletes a rep mailbox credential envelope; allowed for the connection's active editor owner (even while CRM
-- is switched off or the org is offboarding, so leaked or retired OAuth tokens can always be purged) or system context.
-- migration-lint: cross-module #13111 rep_mailbox_credential_drop verifies tenant status and active editor role in ludy_kernel.tenant, tenant_member, and user_account
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_credential_drop(p_connection_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor_type IS DISTINCT FROM 'system' AND NOT (
    v_actor_type = 'user'
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant t
      WHERE t.org_id = v_org AND t.status IN ('active', 'offboarding')
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = v_org AND m.user_id = v_user
        AND m.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
    )
    AND EXISTS (
      SELECT 1 FROM ludy_crm.rep_mailbox_connection c
      WHERE c.org_id = v_org AND c.id = p_connection_id AND c.member_id = v_user
    )
  ) THEN
    RAISE EXCEPTION 'REP_MAILBOX_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  DELETE FROM ludy_crm.rep_mailbox_credential k
  WHERE k.org_id = v_org AND k.id = p_connection_id;
END $$;

-- Reads a sealed rep mailbox credential for worker sync, outbound reply, or disconnect revocation. Worker-only.
-- migration-lint: cross-module #13111 rep_mailbox_credential_get verifies active tenant, CRM app, and active editor membership in ludy_kernel.tenant, tenant_member, and user_account
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_credential_get(p_connection_id uuid)
RETURNS TABLE (
  key_id text,
  envelope bytea,
  provider text,
  mailbox_email text,
  status text,
  sandbox_mode boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_conn ludy_crm.rep_mailbox_connection%ROWTYPE;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_conn
  FROM ludy_crm.rep_mailbox_connection c
  WHERE c.org_id = v_org AND c.id = p_connection_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF v_conn.status NOT IN ('active', 'disconnecting') THEN
    RETURN;
  END IF;
  IF v_conn.status = 'active' AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = v_org AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')
  ) THEN
    RETURN;
  END IF;
  IF v_conn.status = 'active' AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE m.org_id = v_org AND m.user_id = v_conn.member_id
      AND m.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
  ) THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT k.key_id, k.envelope, v_conn.provider, v_conn.mailbox_email, v_conn.status, v_conn.sandbox_mode
    FROM ludy_crm.rep_mailbox_credential k
    WHERE k.org_id = v_org AND k.id = p_connection_id;
END $$;

-- Lists active connections (in active orgs with CRM enabled) and disconnecting connections (in active or
-- offboarding orgs regardless of whether CRM is currently on, so OAuth revocation always completes). Worker-only.
-- migration-lint: cross-module #13111 rep_mailbox_sync_due joins ludy_kernel.tenant, tenant_member, and user_account
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_sync_due(
  p_after_org uuid,
  p_after_id uuid,
  p_limit integer
)
RETURNS TABLE (
  org_id uuid,
  connection_id uuid,
  member_id uuid,
  provider text,
  status text,
  sandbox_mode boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.org_id, c.id, c.member_id, c.provider, c.status, c.sandbox_mode
  FROM ludy_crm.rep_mailbox_connection c
  JOIN ludy_kernel.tenant t
    ON t.org_id = c.org_id
   AND t.status IN ('active', 'offboarding')
  WHERE (p_after_org IS NULL OR (c.org_id, c.id) > (p_after_org, p_after_id))
    AND (
      c.status = 'disconnecting'
      OR (
        t.status = 'active'
        AND ludy_kernel.org_app_on(t.org_id, 'crm')
        AND c.status = 'active'
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
          JOIN ludy_kernel.user_account u ON u.id = m.user_id
          WHERE m.org_id = c.org_id AND m.user_id = c.member_id
            AND m.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
        )
      )
    )
  ORDER BY c.org_id ASC, c.id ASC
  LIMIT LEAST(GREATEST(p_limit, 1), 1000)
$$;

-- Lists orphaned connections whose owning member left the org, became a viewer, or was disabled, OR whose org
-- entered offboarding, so the worker transitions them to 'disconnecting' through Runtime.execute(). Worker-only.
-- migration-lint: cross-module #13111 rep_mailbox_orphans_due checks ludy_kernel.tenant, tenant_member, and user_account
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_orphans_due(p_limit integer)
RETURNS TABLE (
  org_id uuid,
  connection_id uuid,
  reason text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'REP_MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.org_id,
         c.id AS connection_id,
         CASE WHEN t.status = 'offboarding' THEN 'org_offboarding' ELSE 'member_removed' END AS reason
  FROM ludy_crm.rep_mailbox_connection c
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id
  WHERE t.status IN ('active', 'offboarding')
    AND c.status IN ('active', 'paused', 'expired')
    AND (
      t.status = 'offboarding'
      OR NOT EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        JOIN ludy_kernel.user_account u ON u.id = m.user_id
        WHERE m.org_id = c.org_id AND m.user_id = c.member_id
          AND m.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
      )
    )
  ORDER BY c.org_id ASC, c.id ASC
  LIMIT LEAST(GREATEST(p_limit, 1), 500);
END $$;

-- Lists queued pending_send replies older than p_max_age_hours in active orgs with CRM enabled so the worker
-- transitions them to send_failed via Runtime.execute('crm.rep_mailbox.reply_mark'). Worker-only.
-- migration-lint: cross-module #13111 rep_mailbox_expired_pending_due checks ludy_kernel.tenant and org_app_on
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_expired_pending_due(
  p_max_age_hours integer,
  p_limit integer
)
RETURNS TABLE (
  org_id uuid,
  message_id uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'REP_MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT m.org_id, m.id AS message_id
  FROM ludy_crm.rep_mailbox_message m
  JOIN ludy_kernel.tenant t ON t.org_id = m.org_id
  WHERE t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'crm')
    AND m.delivery_status = 'pending_send'
    AND m.created_at < pg_catalog.now() - pg_catalog.make_interval(hours => LEAST(GREATEST(p_max_age_hours, 1), 720))
  ORDER BY m.created_at ASC, m.org_id ASC, m.id ASC
  LIMIT LEAST(GREATEST(p_limit, 1), 500);
END $$;

-- Lists outbound replies stuck in 'sending' longer than p_stale_minutes in active orgs with CRM enabled so the worker
-- recovers them to send_failed via Runtime.execute('crm.rep_mailbox.reply_mark'). Worker-only.
-- migration-lint: cross-module #13111 rep_mailbox_stale_sending_due checks ludy_kernel.tenant and org_app_on
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_stale_sending_due(
  p_stale_minutes integer,
  p_limit integer
)
RETURNS TABLE (
  org_id uuid,
  message_id uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'REP_MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT m.org_id, m.id AS message_id
  FROM ludy_crm.rep_mailbox_message m
  JOIN ludy_kernel.tenant t ON t.org_id = m.org_id
  WHERE t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'crm')
    AND m.delivery_status = 'sending'
    AND m.updated_at < pg_catalog.now() - pg_catalog.make_interval(mins => LEAST(GREATEST(p_stale_minutes, 1), 1440))
  ORDER BY m.org_id ASC, m.id ASC
  LIMIT LEAST(GREATEST(p_limit, 1), 500);
END $$;

-- Worker-only credential-reseal helpers for CREDENTIAL_KEY rotation (#776, #13111).
-- Never granted to ludy_app or tenant roles; callable solely by ludy_worker inside worker reseal passes.
-- migration-lint: cross-module #13111 rep_mailbox_credential_reseal_due joins ludy_kernel.tenant
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_credential_reseal_due(
  p_key_id text,
  p_limit integer,
  p_after_sealed timestamptz,
  p_after_id uuid
)
RETURNS TABLE (org_id uuid, connection_id uuid, key_id text, sealed_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'REP_MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.org_id, k.id AS connection_id, k.key_id, k.sealed_at
  FROM ludy_crm.rep_mailbox_credential k
  JOIN ludy_crm.rep_mailbox_connection c
    ON c.org_id = k.org_id
   AND c.id = k.id
   AND NOT c.sandbox_mode
   AND c.status IN ('active', 'paused', 'disconnecting')
  JOIN ludy_kernel.tenant t
    ON t.org_id = k.org_id
   AND t.status IN ('active', 'offboarding')
  WHERE k.key_id <> p_key_id
    AND (p_after_sealed IS NULL OR (k.sealed_at, k.id) > (p_after_sealed, p_after_id))
  ORDER BY k.sealed_at, k.id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;

-- migration-lint: cross-module #13111 rep_mailbox_credential_key_counts joins ludy_kernel.tenant
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_credential_key_counts()
RETURNS TABLE (key_id text, active bigint, inactive bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'REP_MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.key_id,
    pg_catalog.count(*) FILTER (
      WHERE c.id IS NOT NULL
        AND NOT c.sandbox_mode
        AND c.status IN ('active', 'paused', 'disconnecting')
        AND t.status IN ('active', 'offboarding')
    ),
    pg_catalog.count(*) FILTER (
      WHERE c.id IS NULL
        OR c.sandbox_mode
        OR c.status NOT IN ('active', 'paused', 'disconnecting')
        OR t.status IS NULL
        OR t.status NOT IN ('active', 'offboarding')
    )
  FROM ludy_crm.rep_mailbox_credential k
  LEFT JOIN ludy_crm.rep_mailbox_connection c ON c.org_id = k.org_id AND c.id = k.id
  LEFT JOIN ludy_kernel.tenant t ON t.org_id = k.org_id
  GROUP BY k.key_id;
END $$;

-- migration-lint: cross-module #13111 rep_mailbox_credential_reseal_get joins ludy_kernel.tenant
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_credential_reseal_get(
  p_org uuid,
  p_connection_id uuid
)
RETURNS TABLE (connection_id uuid, provider text, mailbox_email text, key_id text, envelope bytea)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'REP_MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.id AS connection_id, c.provider, c.mailbox_email, k.key_id, k.envelope
  FROM ludy_crm.rep_mailbox_credential k
  JOIN ludy_crm.rep_mailbox_connection c
    ON c.org_id = k.org_id
   AND c.id = k.id
   AND NOT c.sandbox_mode
   AND c.status IN ('active', 'paused', 'disconnecting')
  JOIN ludy_kernel.tenant t
    ON t.org_id = k.org_id
   AND t.status IN ('active', 'offboarding')
  WHERE k.org_id = p_org AND k.id = p_connection_id;
END $$;

-- migration-lint: cross-module #13111 rep_mailbox_credential_reseal checks ludy_kernel.tenant
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_credential_reseal(
  p_org uuid,
  p_connection_id uuid,
  p_from_key_id text,
  p_from_sha256 text,
  p_key_id text,
  p_envelope bytea
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_cred ludy_crm.rep_mailbox_credential%ROWTYPE;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'REP_MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_cred
  FROM ludy_crm.rep_mailbox_credential k
  WHERE k.org_id = p_org AND k.id = p_connection_id
  FOR UPDATE;
  IF NOT FOUND
     OR v_cred.key_id IS DISTINCT FROM p_from_key_id
     OR p_from_key_id = p_key_id
     OR pg_catalog.encode(pg_catalog.sha256(v_cred.envelope), 'hex') IS DISTINCT FROM p_from_sha256
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_crm.rep_mailbox_connection c
       JOIN ludy_kernel.tenant t ON t.org_id = c.org_id
       WHERE c.org_id = p_org
         AND c.id = p_connection_id
         AND NOT c.sandbox_mode
         AND c.status IN ('active', 'paused', 'disconnecting')
         AND t.status IN ('active', 'offboarding')
     ) THEN
    RETURN false;
  END IF;
  UPDATE ludy_crm.rep_mailbox_credential k
  SET key_id = p_key_id,
      envelope = p_envelope,
      sealed_at = pg_catalog.now()
  WHERE k.org_id = p_org AND k.id = p_connection_id;
  RETURN true;
END $$;

-- Checks whether another active or paused non-sandbox connection (in this org or another org) shares
-- the same provider + mailbox_email so disconnecting one Gmail connection does not revoke an active shared grant. Worker-only.
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_grant_shared(
  p_org_id uuid,
  p_connection_id uuid,
  p_provider text,
  p_mailbox_email text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'REP_MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_crm.rep_mailbox_connection c
    WHERE c.provider = p_provider
      AND c.mailbox_email = pg_catalog.lower(pg_catalog.btrim(p_mailbox_email))
      AND c.sandbox_mode = false
      AND c.status IN ('active', 'paused')
      AND NOT (c.org_id = p_org_id AND c.id = p_connection_id)
  );
END $$;

REVOKE ALL ON FUNCTION
  ludy_crm.rep_mailbox_credential_reseal_due(text, integer, timestamptz, uuid),
  ludy_crm.rep_mailbox_credential_key_counts(),
  ludy_crm.rep_mailbox_credential_reseal_get(uuid, uuid),
  ludy_crm.rep_mailbox_credential_reseal(uuid, uuid, text, text, text, bytea),
  ludy_crm.rep_mailbox_stale_sending_due(integer, integer),
  ludy_crm.rep_mailbox_grant_shared(uuid, uuid, text, text)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      'ludy_crm.rep_mailbox_credential_reseal_due(text, integer, timestamptz, uuid), '
      'ludy_crm.rep_mailbox_credential_key_counts(), '
      'ludy_crm.rep_mailbox_credential_reseal_get(uuid, uuid), '
      'ludy_crm.rep_mailbox_credential_reseal(uuid, uuid, text, text, text, bytea), '
      'ludy_crm.rep_mailbox_stale_sending_due(integer, integer), '
      'ludy_crm.rep_mailbox_grant_shared(uuid, uuid, text, text) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_crm.rep_mailbox_credential_reseal_due(text, integer, timestamptz, uuid),
  ludy_crm.rep_mailbox_credential_key_counts(),
  ludy_crm.rep_mailbox_credential_reseal_get(uuid, uuid),
  ludy_crm.rep_mailbox_credential_reseal(uuid, uuid, text, text, text, bytea),
  ludy_crm.rep_mailbox_stale_sending_due(integer, integer),
  ludy_crm.rep_mailbox_grant_shared(uuid, uuid, text, text)
TO ludy_worker;

-- Synchronous PDPL erasure trigger: when a contact is erased (party.erased_at transitions NULL -> NOT NULL),
-- redact ALL synced mailbox messages and Dy proposals for that contact (and any merged duplicates pointing to it)
-- across every rep, including other reps' private_to_rep rows, without exposing any private text to the caller.
-- Trigger-only (zero EXECUTE grants to any application or worker role).
-- migration-lint: cross-module #13111 rep_mailbox_on_party_erased checks merged duplicate ids in ludy_kernel.party
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_on_party_erased()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL THEN
    UPDATE ludy_crm.rep_mailbox_message
       SET from_email = '[đã xoá]',
           to_emails = ARRAY[]::text[],
           subject = '[đã xoá]',
           snippet = '[đã xoá]',
           body_text = '[đã xoá]',
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND (
         contact_id = NEW.id
         OR contact_id IN (
           SELECT p.id FROM ludy_kernel.party p
            WHERE p.org_id = NEW.org_id AND p.duplicate_of = NEW.id
         )
       );

    UPDATE ludy_crm.rep_mailbox_proposal
       SET summary = '[đã xoá]',
           proposed_task_title = NULL,
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND (
         contact_id = NEW.id
         OR contact_id IN (
           SELECT p.id FROM ludy_kernel.party p
            WHERE p.org_id = NEW.org_id AND p.duplicate_of = NEW.id
         )
       );
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_on_party_erased() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_on_party_erased() FROM %I', v_role);
  END LOOP;
END $$;

-- migration-lint: cross-module #13111 attach PDPL erasure trigger to ludy_kernel.party so private_to_rep rows are redacted synchronously on contact erasure
DROP TRIGGER IF EXISTS z_rep_mailbox_party_erased ON ludy_kernel.party;
-- migration-lint: cross-module #13111 attach PDPL erasure trigger to ludy_kernel.party so private_to_rep rows are redacted synchronously on contact erasure
CREATE TRIGGER z_rep_mailbox_party_erased
  AFTER UPDATE OF erased_at ON ludy_kernel.party
  FOR EACH ROW
  WHEN (OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL)
  EXECUTE FUNCTION ludy_crm.rep_mailbox_on_party_erased();

-- Synchronously transitions all rep mailbox connections to 'disconnecting' and fails queued replies
-- when an organization begins offboarding, so the worker revokes OAuth grants before org_purge runs.
-- Trigger-only (zero EXECUTE grants to any application or worker role).
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_on_tenant_offboarding()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status = 'active' AND NEW.status = 'offboarding' THEN
    UPDATE ludy_crm.rep_mailbox_message
       SET delivery_status = 'send_failed',
           send_error = 'Organization offboarding started before reply was sent',
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND delivery_status = 'pending_send';

    UPDATE ludy_crm.rep_mailbox_connection
       SET status = 'disconnecting',
           status_reason = 'org_offboarding',
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND status IN ('active', 'paused', 'expired');
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_on_tenant_offboarding() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_on_tenant_offboarding() FROM %I', v_role);
  END LOOP;
END $$;

-- migration-lint: cross-module #13111 attach org offboarding trigger to ludy_kernel.tenant so rep mailbox OAuth connections move to disconnecting synchronously
DROP TRIGGER IF EXISTS z_rep_mailbox_tenant_offboarding ON ludy_kernel.tenant;
-- migration-lint: cross-module #13111 attach org offboarding trigger to ludy_kernel.tenant so rep mailbox OAuth connections move to disconnecting synchronously
CREATE TRIGGER z_rep_mailbox_tenant_offboarding
  AFTER UPDATE OF status ON ludy_kernel.tenant
  FOR EACH ROW
  WHEN (OLD.status = 'active' AND NEW.status = 'offboarding')
  EXECUTE FUNCTION ludy_crm.rep_mailbox_on_tenant_offboarding();

REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_expired_pending_due(integer, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_expired_pending_due(integer, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.rep_mailbox_expired_pending_due(integer, integer) TO ludy_worker;

-- Owner-only PDPL erasure helper for sales rep mailbox messages and Dy proposals across ALL reps
-- (including other reps' private_to_rep rows invisible to the owner under RLS, merged-duplicate rows
-- filed under a keeper contact, contact-point matches, and Cc-only mentions). Returns aggregate
-- redaction counts only; never exposes private message text, member IDs, or row IDs to the owner.
-- migration-lint: cross-module #13111 rep_mailbox_private_erase checks active owner role in ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.tenant, and duplicate links in ludy_kernel.party
CREATE OR REPLACE FUNCTION ludy_crm.rep_mailbox_private_erase(
  p_kind text,
  p_value text,
  p_party_ids uuid[],
  p_short_number boolean
)
RETURNS TABLE (
  from_count bigint,
  to_count bigint,
  subject_count bigint,
  snippet_count bigint,
  body_count bigint,
  proposal_summary_count bigint,
  proposal_title_count bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_verified_kind text := (SELECT ludy_kernel.ctx_verified()) ->> 'kind';
  v_email text := CASE WHEN p_kind = 'email' THEN pg_catalog.lower(p_value) ELSE NULL END;
  v_party_ids uuid[] := COALESCE(p_party_ids, ARRAY[]::uuid[]);
  v_full_msg_ids uuid[] := ARRAY[]::uuid[];
  v_mark constant text := '[đã xoá]';
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR pg_catalog.left(COALESCE(v_verified_kind, ''), 4) = 'mcp_'
     OR v_verified_kind = 'member_vy'
     OR NOT EXISTS (
       SELECT 1
         FROM ludy_kernel.tenant_member m
         JOIN ludy_kernel.user_account u ON u.id = m.user_id
         JOIN ludy_kernel.tenant t ON t.org_id = m.org_id
        WHERE m.org_id = v_org
          AND m.user_id = ludy_kernel.ctx_user_id()
          AND m.role = 'owner'
          AND u.disabled_at IS NULL
          AND t.status IN ('active', 'offboarding')
     )
  THEN
    RAISE EXCEPTION 'REP_MAILBOX_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  PERFORM ludy_kernel.text_mention_pattern(p_kind, p_value);

  -- Expand erased party ids to include any duplicate records pointing to them.
  IF pg_catalog.cardinality(v_party_ids) > 0 THEN
    SELECT ARRAY(
      SELECT DISTINCT x.id
        FROM (
          SELECT pg_catalog.unnest(v_party_ids) AS id
          UNION ALL
          SELECT p.id
            FROM ludy_kernel.party p
           WHERE p.org_id = v_org
             AND p.duplicate_of = ANY(v_party_ids)
        ) x
    ) INTO v_party_ids;
  END IF;

  WITH matched AS (
    SELECT m.org_id,
           m.id,
           (pg_catalog.cardinality(v_party_ids) > 0 AND m.contact_id = ANY(v_party_ids)) AS party_matched,
           (v_email IS NOT NULL AND pg_catalog.lower(m.from_email) = v_email) AS from_email_matched,
           (v_email IS NOT NULL AND EXISTS (
             SELECT 1 FROM pg_catalog.unnest(m.to_emails) AS e WHERE pg_catalog.lower(e) = v_email
           )) AS to_email_matched,
           (NOT COALESCE(p_short_number, false) AND ludy_kernel.text_mentions(m.subject, p_kind, p_value)) AS subj_text_matched,
           (NOT COALESCE(p_short_number, false) AND ludy_kernel.text_mentions(m.snippet, p_kind, p_value)) AS snip_text_matched,
           (NOT COALESCE(p_short_number, false) AND ludy_kernel.text_mentions(m.body_text, p_kind, p_value)) AS body_text_matched,
           m.direction,
           pg_catalog.cardinality(m.to_emails) AS to_len
      FROM ludy_crm.rep_mailbox_message m
     WHERE m.org_id = v_org
       AND (
         (pg_catalog.cardinality(v_party_ids) > 0 AND m.contact_id = ANY(v_party_ids))
         OR (v_email IS NOT NULL AND pg_catalog.lower(m.from_email) = v_email)
         OR (v_email IS NOT NULL AND EXISTS (
           SELECT 1 FROM pg_catalog.unnest(m.to_emails) AS e WHERE pg_catalog.lower(e) = v_email
         ))
         OR (NOT COALESCE(p_short_number, false) AND (
           ludy_kernel.text_mentions(m.subject, p_kind, p_value)
           OR ludy_kernel.text_mentions(m.snippet, p_kind, p_value)
           OR ludy_kernel.text_mentions(m.body_text, p_kind, p_value)
         ))
       )
     ORDER BY m.id
     FOR UPDATE
  ),
  classified AS (
    SELECT org_id,
           id,
           (
             party_matched
             OR (from_email_matched AND direction = 'inbound')
             OR (to_email_matched AND direction = 'outbound' AND to_len = 1)
           ) AS full_redact,
           (party_matched OR from_email_matched) AS do_from,
           (party_matched OR to_email_matched) AS do_to,
           (party_matched OR (from_email_matched AND direction = 'inbound') OR (to_email_matched AND direction = 'outbound' AND to_len = 1) OR subj_text_matched) AS do_subj,
           (party_matched OR (from_email_matched AND direction = 'inbound') OR (to_email_matched AND direction = 'outbound' AND to_len = 1) OR snip_text_matched) AS do_snip,
           (party_matched OR (from_email_matched AND direction = 'inbound') OR (to_email_matched AND direction = 'outbound' AND to_len = 1) OR body_text_matched) AS do_body,
           subj_text_matched,
           snip_text_matched,
           body_text_matched
      FROM matched
  ),
  updated_msgs AS (
    UPDATE ludy_crm.rep_mailbox_message m
       SET from_email = CASE WHEN c.do_from THEN v_mark ELSE m.from_email END,
           to_emails = CASE
             WHEN c.full_redact THEN ARRAY[]::text[]
             WHEN c.do_to AND v_email IS NOT NULL THEN ARRAY(
               SELECT e FROM pg_catalog.unnest(m.to_emails) AS e WHERE pg_catalog.lower(e) <> v_email
             )
             ELSE m.to_emails
           END,
           subject = CASE
             WHEN c.full_redact THEN v_mark
             WHEN c.subj_text_matched THEN pg_catalog.left(ludy_kernel.text_redact(m.subject, p_kind, p_value, v_mark), 500)
             ELSE m.subject
           END,
           snippet = CASE
             WHEN c.full_redact THEN v_mark
             WHEN c.snip_text_matched THEN pg_catalog.left(ludy_kernel.text_redact(m.snippet, p_kind, p_value, v_mark), 600)
             ELSE m.snippet
           END,
           body_text = CASE
             WHEN c.full_redact THEN v_mark
             WHEN c.body_text_matched THEN pg_catalog.left(ludy_kernel.text_redact(m.body_text, p_kind, p_value, v_mark), 20000)
             ELSE m.body_text
           END,
           delivery_status = CASE
             WHEN m.delivery_status = 'pending_send' THEN 'send_failed'
             ELSE m.delivery_status
           END,
           send_error = CASE
             WHEN m.delivery_status = 'pending_send' THEN 'Reply cancelled because referenced personal data was erased.'
             ELSE m.send_error
           END,
           updated_at = pg_catalog.now()
      FROM classified c
     WHERE m.org_id = c.org_id AND m.id = c.id
    RETURNING m.id, c.full_redact, c.do_from, c.do_to, c.do_subj, c.do_snip, c.do_body
  )
  SELECT COALESCE(pg_catalog.count(*) FILTER (WHERE do_from), 0),
         COALESCE(pg_catalog.count(*) FILTER (WHERE do_to), 0),
         COALESCE(pg_catalog.count(*) FILTER (WHERE do_subj), 0),
         COALESCE(pg_catalog.count(*) FILTER (WHERE do_snip), 0),
         COALESCE(pg_catalog.count(*) FILTER (WHERE do_body), 0),
         COALESCE(pg_catalog.array_agg(id) FILTER (WHERE full_redact), ARRAY[]::uuid[])
    INTO from_count, to_count, subject_count, snippet_count, body_count, v_full_msg_ids
    FROM updated_msgs;

  WITH matched_props AS (
    SELECT p.org_id,
           p.id,
           (
             (pg_catalog.cardinality(v_party_ids) > 0 AND p.contact_id = ANY(v_party_ids))
             OR (pg_catalog.cardinality(v_full_msg_ids) > 0 AND p.message_id = ANY(v_full_msg_ids))
           ) AS full_redact,
           (NOT COALESCE(p_short_number, false) AND ludy_kernel.text_mentions(p.summary, p_kind, p_value)) AS sum_text_matched,
           (NOT COALESCE(p_short_number, false) AND p.proposed_task_title IS NOT NULL AND ludy_kernel.text_mentions(p.proposed_task_title, p_kind, p_value)) AS title_text_matched
      FROM ludy_crm.rep_mailbox_proposal p
     WHERE p.org_id = v_org
       AND (
         (pg_catalog.cardinality(v_party_ids) > 0 AND p.contact_id = ANY(v_party_ids))
         OR (pg_catalog.cardinality(v_full_msg_ids) > 0 AND p.message_id = ANY(v_full_msg_ids))
         OR (NOT COALESCE(p_short_number, false) AND (
           ludy_kernel.text_mentions(p.summary, p_kind, p_value)
           OR (p.proposed_task_title IS NOT NULL AND ludy_kernel.text_mentions(p.proposed_task_title, p_kind, p_value))
         ))
       )
     ORDER BY p.id
     FOR UPDATE
  ),
  updated_props AS (
    UPDATE ludy_crm.rep_mailbox_proposal p
       SET summary = CASE
             WHEN mp.full_redact THEN v_mark
             WHEN mp.sum_text_matched THEN COALESCE(
               NULLIF(pg_catalog.btrim(pg_catalog.left(ludy_kernel.text_redact(p.summary, p_kind, p_value, v_mark), 600)), ''),
               v_mark
             )
             ELSE p.summary
           END,
           proposed_task_title = CASE
             WHEN mp.full_redact THEN NULL
             WHEN mp.title_text_matched THEN NULLIF(
               pg_catalog.btrim(pg_catalog.left(ludy_kernel.text_redact(p.proposed_task_title, p_kind, p_value, v_mark), 240)),
               ''
             )
             ELSE p.proposed_task_title
           END,
           updated_at = pg_catalog.now()
      FROM matched_props mp
     WHERE p.org_id = mp.org_id AND p.id = mp.id
    RETURNING (mp.full_redact OR mp.sum_text_matched) AS do_sum,
              (mp.full_redact OR mp.title_text_matched) AS do_title
  )
  SELECT COALESCE(pg_catalog.count(*) FILTER (WHERE do_sum), 0),
         COALESCE(pg_catalog.count(*) FILTER (WHERE do_title), 0)
    INTO proposal_summary_count, proposal_title_count
    FROM updated_props;

  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_private_erase(text, text, uuid[], boolean) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (
      rolname LIKE 'ludy\_%' ESCAPE '\'
      OR rolname LIKE 'crove\_%' ESCAPE '\'
      OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
    )
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_private_erase(text, text, uuid[], boolean) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.rep_mailbox_private_erase(text, text, uuid[], boolean) TO ludy_tenant;

REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_oauth_begin(text, text, text, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker;
REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_oauth_consume(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker;
REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_credential_put(uuid, text, bytea) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker;
REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_credential_drop(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker;
REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_credential_get(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker;
REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_sync_due(uuid, uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker;
REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_orphans_due(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.rep_mailbox_orphans_due(integer) FROM %I', v_role);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_crm.rep_mailbox_oauth_begin(text, text, text, integer) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_crm.rep_mailbox_oauth_consume(text, text) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_crm.rep_mailbox_credential_put(uuid, text, bytea) TO ludy_app, ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_crm.rep_mailbox_credential_drop(uuid) TO ludy_app, ludy_worker;
-- Reading sealed tokens and sweeping across orgs are strictly worker-only.
GRANT EXECUTE ON FUNCTION ludy_crm.rep_mailbox_credential_get(uuid) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_crm.rep_mailbox_sync_due(uuid, uuid, integer) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_crm.rep_mailbox_orphans_due(integer) TO ludy_worker;

-- ============================================================================
-- 6. pg-boss queues for mailbox sync/send and Dy next-step extraction
-- ============================================================================
-- migration-lint: cross-module #13111 register pg-boss queues for CRM rep mailbox sync and Dy extraction
SELECT ludy_jobs.create_queue('crm-rep-mailbox-sync', '{"policy":"stately","deadLetter":"kernel-job.dlq"}'::jsonb);
-- migration-lint: cross-module #13111 register pg-boss queue for CRM rep mailbox Dy extraction
SELECT ludy_jobs.create_queue('crm-rep-mailbox-extract', '{"policy":"stately","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ============================================================================
-- 7. Restate ludy_kernel.org_purge(integer) verbatim adding the 4 rep_mailbox tables
-- ============================================================================
-- migration-lint: cross-module #13111 org_purge restates the full cross-module table list from 20270610170000_ludy_ads_conversions_api.sql verbatim, adding ludy_crm.rep_mailbox_proposal, ludy_crm.rep_mailbox_message, ludy_crm.rep_mailbox_credential, and ludy_crm.rep_mailbox_connection ahead of ludy_crm.rep_style_profile
CREATE OR REPLACE FUNCTION ludy_kernel.org_purge(p_min_days integer)
 RETURNS TABLE(outcome text, counts jsonb, blob_keys text[])
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_refusal text;
  v_n bigint;
  v_t text;
  v_deleted jsonb := '{}'::jsonb;
  v_pinned jsonb := '{}'::jsonb;
  v_anonymized bigint;
  v_keep_proposal uuid[];
  v_keep_task uuid[];
  v_keep_position uuid[];
  v_keep_run uuid[];
  v_keep_agent uuid[];
  v_keep_variant uuid[];
  v_keep_post uuid[];
  v_keep_connection uuid[];
  v_keep_party uuid[];
  v_keep_file uuid[];
  v_keep_signed_file uuid[];
  v_keys text[];
  v_conversation_keys text[];
  v_note_attachment_keys text[];
  v_project_attachment_keys text[];
  v_hr_cv_keys text[];
  v_coworker_attachment_keys text[];
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.provider_event_pending', 'ludy_email.provider_account_secret', 'ludy_email.provider_account',
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.journey_step_log', 'ludy_email.journey_enrollment', 'ludy_email.journey',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.outgoing_webhook_delivery', 'ludy_messenger.outgoing_webhook', 'ludy_messenger.incoming_webhook', 'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_kernel.external_mcp_action_proposal', 'ludy_kernel.external_mcp_tool', 'ludy_kernel.external_mcp_server_secret', 'ludy_kernel.external_mcp_server',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection', 'ludy_sign.member_ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_change_request',
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope_post_seal_state', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.web_chat_session', 'ludy_kernel.web_chat_widget', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_comment_log', 'ludy_kernel.conversation_comment_opt_out', 'ludy_kernel.conversation_comment_suggestion', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_comment_rule', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.conversion_destination_secret', 'ludy_ads.conversion_event_log', 'ludy_ads.conversion_destination', 'ludy_ads.party_conversion_consent', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_attachment', 'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_rfi_submittal_entry', 'ludy_projects.project_rfi_submittal',
    'ludy_projects.project_drawing_revisions', 'ludy_projects.project_drawings',
    'ludy_projects.project_equipment_photos', 'ludy_projects.project_equipment_checkouts', 'ludy_projects.project_equipment_assets',
    'ludy_projects.project_punch_item_photos', 'ludy_projects.project_punch_items', 'ludy_projects.project_handovers',
    'ludy_projects.project_material_receipt',
    'ludy_projects.project_subcontract_cert', 'ludy_projects.project_subcontract',
    'ludy_projects.project_site_log_photo', 'ludy_projects.project_site_log',
    'ludy_projects.project_deliverable_proof_pin', 'ludy_projects.project_deliverable_proof_revision', 'ludy_projects.project_deliverable_proof',
    'ludy_projects.project_snag', 'ludy_projects.project_warranty',
    'ludy_projects.project_cash_advance_settlement', 'ludy_projects.project_cash_advance', 'ludy_projects.project_material_return', 'ludy_projects.project_material_issue',
    'ludy_projects.project_work_order_attachment', 'ludy_projects.project_work_order_submission', 'ludy_projects.project_work_order',
    'ludy_projects.project_expense',
    'ludy_projects.project_budget_line',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_notification', 'ludy_projects.portal_zns_consent', 'ludy_projects.portal_messaging_settings', 'ludy_projects.portal_otp', 'ludy_projects.portal_csat_rating', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.partner_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_overage_event', 'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_notice', 'ludy_finance.payment_collection_hook', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.lead_score_snapshot', 'ludy_crm.lead_score_rule', 'ludy_crm.restock_waitlist', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.lifecycle_reminder', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_mailbox_proposal', 'ludy_crm.rep_mailbox_message', 'ludy_crm.rep_mailbox_credential', 'ludy_crm.rep_mailbox_connection', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.affiliate_commission_ledger', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.gift_card_ledger', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.affiliate_partner', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.gift_card', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.campaign_qr_scan_daily', 'ludy_social.campaign_qr',
    'ludy_social.landing_page_catalog_item', 'ludy_social.landing_page_submission', 'ludy_social.landing_page',
    'ludy_social.marketing_campaign_item', 'ludy_social.marketing_campaign',
    'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.listening_item', 'ludy_social.listening_source_secret', 'ludy_social.listening_source',
    'ludy_social.media_tag', 'ludy_social.metric_snapshot',
    'ludy_social.notification', 'ludy_social.notification_mail_off', 'ludy_social.notification_mute', 'ludy_social.occasion_off',
    'ludy_social.post_comment', 'ludy_social.post_media', 'ludy_social.post_version', 'ludy_social.publish_hold', 'ludy_social.report_link',
    'ludy_social.report_schedule_run', 'ludy_social.report_schedule', 'ludy_social.review_feedback',
    'ludy_social.review_link_post', 'ludy_social.review_link', 'ludy_social.short_link_click',
    'ludy_social.short_link', 'ludy_social.snippet', 'ludy_social.watermark', 'ludy_social.report_branding', 'ludy_social.goal', 'ludy_social.banned_word', 'ludy_social.external_import', 'ludy_social.external_post', 'ludy_social.review_check', 'ludy_social.digest_week', 'ludy_social.channel_option', 'ludy_social.media_attribution', 'ludy_social.saved_view', 'ludy_social.media_archive'];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_PURGE_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kernel.org.purge:' || v_org::text, 0));
  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_org FOR UPDATE;
  v_refusal := ludy_kernel.org_purge_refusal(v_org, p_min_days);
  IF v_refusal IS NOT NULL THEN
    outcome := v_refusal;
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('ludy.org_purge', v_org::text, true);
  DELETE FROM ludy_crm.attribution_touch t WHERE t.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_crm.attribution_touch', v_n);
  DELETE FROM ludy_email.campaign_link cl WHERE cl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_link', v_n);
  DELETE FROM ludy_email.campaign_recipient cr WHERE cr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_recipient', v_n);
  DELETE FROM ludy_email.campaign_approval ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_approval', v_n);
  DELETE FROM ludy_email.campaign c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign', v_n);
  DELETE FROM ludy_email.audience_member am WHERE am.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience_member', v_n);
  DELETE FROM ludy_email.audience a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience', v_n);
  DELETE FROM ludy_email.marketing_setting ms WHERE ms.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.marketing_setting', v_n);
  DELETE FROM ludy_email.unsubscribe_revocation ur WHERE ur.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.unsubscribe_revocation', v_n);
  DELETE FROM ludy_email.opt_in_token oit WHERE oit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.opt_in_token', v_n);
  DELETE FROM ludy_email.subscription sub WHERE sub.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.subscription', v_n);
  DELETE FROM ludy_email.consent_event ce WHERE ce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.consent_event', v_n);
  DELETE FROM ludy_kernel.task_comment c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task_comment', v_n);
  DELETE FROM ludy_social.post_approval a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_approval', v_n);
  DELETE FROM ludy_sign.signing_event se WHERE se.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_sign.signing_event', v_n);
  v_keep_signed_file := ARRAY(SELECT d.signed_file_id FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org AND d.signed_file_id IS NOT NULL);
  DELETE FROM ludy_finance.einvoice_notice n WHERE n.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_notice', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_notice dwn WHERE dwn.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_notice', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_event dwe WHERE dwe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_event', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_hook dwh WHERE dwh.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_hook', v_n);
  DELETE FROM ludy_finance.disbursement_batch_item dbi WHERE dbi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch_item', v_n);
  DELETE FROM ludy_finance.disbursement_batch db WHERE db.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch', v_n);
  DELETE FROM ludy_finance.disbursement_limit_policy dlp WHERE dlp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_limit_policy', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_invoice_generation rig WHERE rig.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_generation', v_n);
  DELETE FROM ludy_finance.recurring_invoice_template rit WHERE rit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_template', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice_run rsr WHERE rsr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice_run', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice rsi WHERE rsi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice', v_n);
  DELETE FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft_line', v_n);
  DELETE FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
  DELETE FROM ludy_hr.candidate_email_delivery ced WHERE ced.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_email_delivery', v_n);
  DELETE FROM ludy_hr.candidate_stage_transition cst WHERE cst.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_stage_transition', v_n);
  DELETE FROM ludy_hr.attendance_import_batch aib WHERE aib.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_import_batch', v_n);
  DELETE FROM ludy_hr.employee_profile_change_request pcr WHERE pcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_profile_change_request', v_n);
  DELETE FROM ludy_hr.employment_letter_request elr WHERE elr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employment_letter_request', v_n);
  DELETE FROM ludy_hr.pit_finalization_item pfi WHERE pfi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.pit_finalization_item', v_n);
  DELETE FROM ludy_hr.approval_delegation ad WHERE ad.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.approval_delegation', v_n);
  DELETE FROM ludy_hr.salary_advance_installment sai WHERE sai.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_installment', v_n);
  DELETE FROM ludy_hr.salary_advance_request r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_request', v_n);
  DELETE FROM ludy_hr.leave_carryover_entry lce WHERE lce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.leave_carryover_entry', v_n);
  DELETE FROM ludy_hr.employee_recognition_discipline erd WHERE erd.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_recognition_discipline', v_n);
  DELETE FROM ludy_hr.payroll_adjustment_item a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_adjustment_item', v_n);
  DELETE FROM ludy_hr.commission_statement_line csl WHERE csl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_statement_line', v_n);
  DELETE FROM ludy_hr.commission_plan cp WHERE cp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_plan', v_n);
  DELETE FROM ludy_hr.headcount_budget_line hbl WHERE hbl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.headcount_budget_line', v_n);
  DELETE FROM ludy_hr.payroll_budget_plan pbp WHERE pbp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_budget_plan', v_n);
  DELETE FROM ludy_hr.global_deduction_rule gdr WHERE gdr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.global_deduction_rule', v_n);
  DELETE FROM ludy_hr.staff_expense_claim sec WHERE sec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_claim', v_n);
  DELETE FROM ludy_hr.staff_expense_policy sep WHERE sep.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_policy', v_n);
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
  DELETE FROM ludy_hr.attendance_bonus_policy abp WHERE abp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_bonus_policy', v_n);
  DELETE FROM ludy_hr.comp_off_entry coe WHERE coe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.comp_off_entry', v_n);
  DELETE FROM ludy_hr.timesheet_confirmation tc WHERE tc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_confirmation', v_n);
  DELETE FROM ludy_hr.timesheet_period tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_period', v_n);
  DELETE FROM ludy_hr.attendance_correction_request acr WHERE acr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_correction_request', v_n);
  DELETE FROM ludy_hr.org_holiday_override oho WHERE oho.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.org_holiday_override', v_n);
  DELETE FROM ludy_hr.business_trip_request b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_request', v_n);
  DELETE FROM ludy_hr.payslip_email_delivery ped WHERE ped.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_email_delivery', v_n);
  DELETE FROM ludy_hr.payslip_receipt pr WHERE pr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_receipt', v_n);
  DELETE FROM ludy_hr.policy_acknowledgement pa WHERE pa.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.policy_acknowledgement', v_n);
  DELETE FROM ludy_hr.bhxh_c12_reconcile bcr WHERE bcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.bhxh_c12_reconcile', v_n);
  DELETE FROM ludy_hr.payroll_branch_allocation pba WHERE pba.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_branch_allocation', v_n);
  DELETE FROM ludy_hr.payroll_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_line', v_n);
  DELETE FROM ludy_hr.payroll_run r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_run', v_n);
  DELETE FROM ludy_hr.employee_lifecycle_change elc WHERE elc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_lifecycle_change', v_n);
  DELETE FROM ludy_hr.contract_addendum ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.contract_addendum', v_n);
  DELETE FROM ludy_hr.employee_certificate ec WHERE ec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_certificate', v_n);
  DELETE FROM ludy_hr.employee_document ed WHERE ed.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_document', v_n);
  DELETE FROM ludy_hr.payroll_employment e WHERE e.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_employment', v_n);
  -- ludy_kernel.tax_profile_purge_gate() (BEFORE DELETE trigger a_tax_profile_purge_gate) checks the exact
  -- PG_CONTEXT caller frame for the statement below: keep `DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;`
  -- verbatim inside the ludy.org_purge window (covered by books-regime-write-path.db.test.ts).
  -- Pin lc_messages to 'C' when running as superuser so non-English server locales do not translate PG_CONTEXT
  -- frames (#6293), then restore the prior lc_messages value immediately after.
  v_prev_lc_messages := pg_catalog.current_setting('lc_messages', true);
  v_pin_lc_messages := coalesce(v_prev_lc_messages, '') NOT IN ('C', 'POSIX')
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', 'C', true);
  END IF;
  DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tax_profile', v_n);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', coalesce(v_prev_lc_messages, ''), true);
  END IF;
  PERFORM pg_catalog.set_config('ludy.org_purge', '', true);

  v_keep_proposal := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT d.proposal_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
      UNION
      SELECT c.proposal_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.proposal_id IS NOT NULL
      UNION
      SELECT j.proposal_id FROM ludy_finance.journal_voucher j WHERE j.org_id = v_org AND j.proposal_id IS NOT NULL
      UNION
      SELECT a.proposal_id FROM ludy_finance.employee_advance a WHERE a.org_id = v_org AND a.proposal_id IS NOT NULL
      UNION
      SELECT ec.proposal_id FROM ludy_finance.expense_claim ec WHERE ec.org_id = v_org AND ec.proposal_id IS NOT NULL
      UNION
      SELECT e.source_id FROM ludy_finance.journal_entry e
      WHERE e.org_id = v_org AND e.source_type = 'kernel.proposal' AND e.source_id IS NOT NULL
      UNION
      SELECT p.id FROM ludy_kernel.proposal p
      WHERE p.org_id = v_org AND p.command = 'finance.journal.reverse' AND p.status = 'executed'
        AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                    WHERE e.org_id = v_org AND e.source_type = 'reversal' AND e.reverses_entry_id::pg_catalog.text = pg_catalog.lower(p.payload ->> 'entryId'))
      UNION
      SELECT r.resubmitted_from FROM ludy_kernel.proposal r JOIN k ON r.org_id = v_org AND r.id = k.id WHERE r.resubmitted_from IS NOT NULL
    ) SELECT id FROM k);
  v_keep_task := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT c.task_id FROM ludy_kernel.task_comment c WHERE c.org_id = v_org
      UNION
      SELECT r.source_task_id FROM ludy_kernel.proposal r
      WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.source_task_id IS NOT NULL
      UNION
      SELECT t.parent_task_id FROM ludy_kernel.task t JOIN k ON t.org_id = v_org AND t.id = k.id WHERE t.parent_task_id IS NOT NULL
    ) SELECT id FROM k);
  v_keep_run := ARRAY(
    SELECT t.checkout_run_id FROM ludy_kernel.task t
    WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.checkout_run_id IS NOT NULL
    UNION
    SELECT r.requested_by_run FROM ludy_kernel.proposal r
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.requested_by_run IS NOT NULL);
  v_keep_position := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT t.assignee_position_id FROM ludy_kernel.task t
      WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.assignee_position_id IS NOT NULL
      UNION
      SELECT p.reports_to FROM ludy_kernel.position p JOIN k ON p.org_id = v_org AND p.id = k.id WHERE p.reports_to IS NOT NULL
    ) SELECT id FROM k);
  v_keep_agent := ARRAY(
    SELECT p.holder_agent_id FROM ludy_kernel.position p
    WHERE p.org_id = v_org AND p.id = ANY (v_keep_position) AND p.holder_agent_id IS NOT NULL
    UNION
    SELECT r.agent_id FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id = ANY (v_keep_run) AND r.agent_id IS NOT NULL
    UNION
    SELECT a.agent FROM ludy_kernel.proposal r
    CROSS JOIN LATERAL (VALUES (r.requested_by_agent), (r.decided_by_agent)) a(agent)
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND a.agent IS NOT NULL);
  v_keep_variant := ARRAY(SELECT DISTINCT a.variant_id FROM ludy_social.post_approval a WHERE a.org_id = v_org);
  v_keep_post := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT a.post_id FROM ludy_social.post_approval a WHERE a.org_id = v_org
      UNION
      SELECT s.src FROM ludy_social.post p JOIN k ON p.org_id = v_org AND p.id = k.id
      CROSS JOIN LATERAL (VALUES (p.repost_of), (p.recurrence_source_id)) s(src) WHERE s.src IS NOT NULL
    ) SELECT id FROM k);
  v_keep_connection := ARRAY(
    SELECT DISTINCT v.channel_connection_id FROM ludy_social.post_variant v
    WHERE v.org_id = v_org AND v.id = ANY (v_keep_variant) AND v.channel_connection_id IS NOT NULL);
  v_keep_party := ARRAY(
    SELECT d.party_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.party_id IS NOT NULL
    UNION
    SELECT c.party_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.party_id IS NOT NULL
    UNION
    SELECT l.party_id FROM ludy_finance.journal_line l WHERE l.org_id = v_org AND l.party_id IS NOT NULL);
  v_keep_file := ARRAY(
    SELECT d.source_file_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.source_file_id IS NOT NULL
    UNION
    SELECT x.file_id
    FROM ludy_finance.purchase_document d
    JOIN ludy_kernel.extraction x ON x.org_id = d.org_id AND x.original_of_proposal_id = d.proposal_id
    WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
    UNION
    SELECT l.file_id FROM ludy_finance.portal_invoice_list l WHERE l.org_id = v_org AND l.file_id IS NOT NULL
    UNION
    SELECT r.file_id FROM ludy_finance.tax_filing_receipt r WHERE r.org_id = v_org AND r.file_id IS NOT NULL
    UNION
    SELECT e.attachment_file_id FROM ludy_finance.tax_risk_explanation e WHERE e.org_id = v_org AND e.attachment_file_id IS NOT NULL);
  v_keep_file := v_keep_file || v_keep_signed_file;

  DELETE FROM ludy_finance.expense_claim_line WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim_line', v_n);
  DELETE FROM ludy_finance.expense_claim WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim', v_n);
  DELETE FROM ludy_finance.employee_advance WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.employee_advance', v_n);

  DELETE FROM ludy_finance.recurring_expense_generation WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_generation', v_n);
  DELETE FROM ludy_finance.recurring_expense_template WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_template', v_n);
  DELETE FROM ludy_finance.expense_budget WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_budget', v_n);

  DELETE FROM ludy_kernel.proposal r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_proposal);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.proposal', v_n);

  v_conversation_keys := ARRAY(
    SELECT a.storage_key FROM ludy_kernel.conversation_attachment a
    WHERE a.org_id = v_org AND a.state = 'stored' AND a.storage_key LIKE 'conversation/' || v_org::text || '/%' ORDER BY 1);
  v_note_attachment_keys := ARRAY(
    SELECT a.storage_key FROM ludy_notes.attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'notes/' || v_org::text || '/%' ORDER BY 1);
  v_project_attachment_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT a.storage_key AS k FROM ludy_projects.task_attachment a
      WHERE a.org_id = v_org AND a.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ca.storage_key AS k FROM ludy_projects.project_comms_attachment ca
      WHERE ca.org_id = v_org AND ca.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.task_attachment_blob_cleanup d
      WHERE d.org_id = v_org AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.portal_document_request d
      WHERE d.org_id = v_org AND d.storage_key IS NOT NULL AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT wa.storage_key AS k FROM ludy_projects.project_work_order_attachment wa
      WHERE wa.org_id = v_org AND wa.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.photo_storage_key IS NOT NULL AND ps.photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.resolved_photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.resolved_photo_storage_key IS NOT NULL AND ps.resolved_photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pr.storage_key AS k FROM ludy_projects.project_deliverable_proof_revision pr
      WHERE pr.org_id = v_org AND pr.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT slp.storage_key AS k FROM ludy_projects.project_site_log_photo slp
      WHERE slp.org_id = v_org AND slp.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pip.storage_key AS k FROM ludy_projects.project_punch_item_photos pip
      WHERE pip.org_id = v_org AND pip.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pep.storage_key AS k FROM ludy_projects.project_equipment_photos pep
      WHERE pep.org_id = v_org AND pep.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT dr.storage_key AS k FROM ludy_projects.project_drawing_revisions dr
      WHERE dr.org_id = v_org AND dr.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);
  v_coworker_attachment_keys := ARRAY(
    SELECT DISTINCT a.storage_key FROM ludy_kernel.member_coworker_attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'coworker/' || v_org::text || '/%' ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, coworker_key, external_agent_id)
  SELECT e.org_id, e.coworker_key, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org
    AND e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
    AND (e.external_agent_id IS NOT NULL OR e.status = 'active' OR e.removal_pending)
  ON CONFLICT DO NOTHING;

  UPDATE ludy_hr.payroll_employee pe SET manager_employee_id = NULL
  WHERE pe.org_id = v_org AND pe.manager_employee_id IS NOT NULL;

  FOREACH v_t IN ARRAY v_kernel_first || v_social LOOP
    EXECUTE pg_catalog.format('DELETE FROM %s WHERE org_id = $1', v_t::regclass) USING v_org;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_deleted := v_deleted || pg_catalog.jsonb_build_object(v_t, v_n);
  END LOOP;

  DELETE FROM ludy_finance.stock_lot l
  WHERE l.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_transfer_line tl WHERE tl.org_id = v_org AND tl.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_count_line cl WHERE cl.org_id = v_org AND cl.lot_id = l.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_lot', v_n);

  DELETE FROM ludy_finance.stock_item i
  WHERE i.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.item_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_lot l WHERE l.org_id = v_org AND l.item_id = i.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_item', v_n);

  DELETE FROM ludy_social.post_variant v WHERE v.org_id = v_org AND v.id <> ALL (v_keep_variant);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_variant', v_n);
  DELETE FROM ludy_social.post p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_post);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post', v_n);
  DELETE FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id <> ALL (v_keep_connection);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.channel_connection', v_n);

  DELETE FROM ludy_ads.ad_token_seal s WHERE s.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_seal', v_n);
  DELETE FROM ludy_ads.ad_token_revoke r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_revoke', v_n);

  DELETE FROM ludy_kernel.task t WHERE t.org_id = v_org AND t.id <> ALL (v_keep_task);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task', v_n);
  DELETE FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_run);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.ai_run', v_n);
  DELETE FROM ludy_kernel.position p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_position);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.position', v_n);
  DELETE FROM ludy_kernel.agent a WHERE a.org_id = v_org AND a.id <> ALL (v_keep_agent);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.agent', v_n);

  DELETE FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tenant_member', v_n);

  UPDATE ludy_kernel.party p SET duplicate_of = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party) AND p.duplicate_of IS NOT NULL;
  UPDATE ludy_kernel.party p SET address = NULL, email = NULL, email_trust = NULL, email_source_conversation_id = NULL, phone = NULL, phone_trust = NULL, phone_source_conversation_id = NULL, job_title = NULL, website = NULL, verified_by = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party)
    AND (p.address IS NOT NULL OR p.email IS NOT NULL OR p.email_trust IS NOT NULL OR p.email_source_conversation_id IS NOT NULL OR p.phone IS NOT NULL OR p.phone_trust IS NOT NULL OR p.phone_source_conversation_id IS NOT NULL OR p.job_title IS NOT NULL OR p.website IS NOT NULL OR p.verified_by IS NOT NULL);
  GET DIAGNOSTICS v_anonymized = ROW_COUNT;
  DELETE FROM ludy_kernel.party p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_party);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.party', v_n);

  WITH gone AS (
    DELETE FROM ludy_kernel.file f WHERE f.org_id = v_org AND f.id <> ALL (v_keep_file) RETURNING f.storage_key
  )
  SELECT pg_catalog.count(*), ARRAY(
    SELECT DISTINCT g.storage_key FROM gone g
    WHERE g.storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = g.storage_key)
    ORDER BY 1)
  INTO v_n, v_keys FROM gone;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.file', v_n);
  v_keys := ARRAY(
    SELECT DISTINCT x FROM pg_catalog.unnest(COALESCE(v_keys, ARRAY[]::text[]) || v_hr_cv_keys) AS x ORDER BY 1
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys || v_coworker_attachment_keys;

  DELETE FROM ludy_kernel.inbound_message m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.inbound_message', v_n);

  v_pinned := pg_catalog.jsonb_build_object(
    'ludy_kernel.task_comment', (SELECT pg_catalog.count(*) FROM ludy_kernel.task_comment c WHERE c.org_id = v_org),
    'ludy_kernel.task', pg_catalog.cardinality(v_keep_task),
    'ludy_kernel.ai_run', pg_catalog.cardinality(v_keep_run),
    'ludy_kernel.position', pg_catalog.cardinality(v_keep_position),
    'ludy_kernel.agent', pg_catalog.cardinality(v_keep_agent),
    'ludy_social.post_approval', (SELECT pg_catalog.count(*) FROM ludy_social.post_approval a WHERE a.org_id = v_org),
    'ludy_social.post_variant', pg_catalog.cardinality(v_keep_variant),
    'ludy_social.post', pg_catalog.cardinality(v_keep_post),
    'ludy_kernel.channel_connection', pg_catalog.cardinality(v_keep_connection),
    'ludy_finance.stock_lot', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_lot l WHERE l.org_id = v_org),
    'ludy_finance.stock_item', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_item i WHERE i.org_id = v_org));

  UPDATE ludy_kernel.tenant t SET status = 'closed' WHERE t.org_id = v_org;

  outcome := 'ok';
  counts := pg_catalog.jsonb_build_object(
    'deleted', v_deleted,
    'pinned', v_pinned,
    'anonymized', pg_catalog.jsonb_build_object('ludy_kernel.party', v_anonymized),
    'keptFiles', pg_catalog.cardinality(v_keep_file),
    'keptParties', pg_catalog.cardinality(v_keep_party),
    'keptProposals', pg_catalog.cardinality(v_keep_proposal));
  blob_keys := v_keys;
  RETURN NEXT;
END $$;

-- migration-lint: cross-module #13111 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #13111 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13111 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13111 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
