-- SPDX-License-Identifier: AGPL-3.0-only
-- Owner/admin-only grant-to-coworker link for MCP company grants and Engage approval cards (#8293; follow-up of #8200, ADR-0051 decision 10).
--
--   ludy_kernel.agent_grant.coworker       nullable canonical coworker key ('gm', 'finance', 'sales', 'marketing'), set only by an owner or admin
--                                          on a company grant (never on a member grant, never by the MCP client).
--   ludy_kernel.proposal.mcp_coworker      nullable canonical coworker key stamped at INSERT time by mcp_proposal_cap() from the grant's own
--                                          record (always forced NULL when requested_by_grant IS NULL) and frozen on UPDATE by
--                                          proposal_keep_mcp_provenance() (and on terminal rows by proposal_status_guard()).
--   ludy_kernel.mcp_grant_coworkers()      returns (id, coworker) for the same grants mcp_grant_list() lists, keeping mcp_grant_list()'s
--                                          return signature untouched so every earlier migration stays re-appliable.
--   ludy_kernel.mcp_grant_set_coworker     owner/admin-only definer that sets or clears coworker on a live company grant of the org in context.
--   ludy_kernel.mcp_pairing_issue_coworker owner/admin-only definer that issues a pairing code bound to an optional coworker key (keeping
--                                          mcp_pairing_issue(bytea, text) intact for existing callers); mcp_pairing_redeem copies it to agent_grant.
-- No new tables: org_purge already purges both ludy_kernel.agent_grant and ludy_kernel.proposal.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- agent_grant.coworker (company grants only)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_kernel.agent_grant ADD COLUMN IF NOT EXISTS coworker text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'agent_grant_coworker_ck'
      AND conrelid = 'ludy_kernel.agent_grant'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.agent_grant
      ADD CONSTRAINT agent_grant_coworker_ck
      CHECK (coworker IS NULL OR coworker IN ('gm', 'finance', 'sales', 'marketing'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'agent_grant_coworker_kind_ck'
      AND conrelid = 'ludy_kernel.agent_grant'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.agent_grant
      ADD CONSTRAINT agent_grant_coworker_kind_ck
      CHECK (kind = 'company' OR coworker IS NULL);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- proposal.mcp_coworker (stamped by mcp_proposal_cap, frozen on UPDATE)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_kernel.proposal ADD COLUMN IF NOT EXISTS mcp_coworker text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'proposal_mcp_coworker_ck'
      AND conrelid = 'ludy_kernel.proposal'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.proposal
      ADD CONSTRAINT proposal_mcp_coworker_ck
      CHECK (mcp_coworker IS NULL OR mcp_coworker IN ('gm', 'finance', 'sales', 'marketing'));
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_kernel.proposal DROP CONSTRAINT IF EXISTS proposal_mcp_grant_shape;
  ALTER TABLE ludy_kernel.proposal ADD CONSTRAINT proposal_mcp_grant_shape
    CHECK ((requested_by_grant IS NULL) = (mcp_client_name IS NULL)
           AND (requested_by_grant IS NULL) = (mcp_client_host IS NULL)
           AND (requested_by_grant IS NOT NULL OR mcp_coworker IS NULL)
           AND (requested_by_grant IS NULL
                OR (requested_by_agent IS NULL
                    AND tainted
                    AND pg_catalog.char_length(mcp_client_name) BETWEEN 1 AND 120
                    AND pg_catalog.char_length(mcp_client_host) BETWEEN 1 AND 253))) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_kernel.proposal VALIDATE CONSTRAINT proposal_mcp_grant_shape;

-- Keep mcp_coworker immutable alongside requested_by_grant, mcp_client_name and mcp_client_host on every UPDATE.
CREATE OR REPLACE FUNCTION ludy_kernel.proposal_keep_mcp_provenance() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.requested_by_grant, NEW.mcp_client_name, NEW.mcp_client_host, NEW.mcp_coworker)
     IS DISTINCT FROM (OLD.requested_by_grant, OLD.mcp_client_name, OLD.mcp_client_host, OLD.mcp_coworker) THEN
    RAISE EXCEPTION 'PROPOSAL_PROVENANCE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.proposal_keep_mcp_provenance() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.proposal_keep_mcp_provenance() FROM %I', v_role);
  END LOOP;
END $$;

-- Restate mcp_proposal_cap() whole from 20270125400000_crove_kernel_mcp_proposal_notice.sql, stamping NEW.mcp_coworker
-- exclusively from ludy_kernel.agent_grant.coworker (and forcing NULL whenever requested_by_grant IS NULL).
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_proposal_cap() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_grant integer;
  v_org integer;
  v_name text;
  v_host text;
  v_user uuid;
  v_coworker text;
BEGIN
  IF NEW.requested_by_grant IS NULL THEN
    NEW.mcp_coworker := NULL;
    RETURN NEW;
  END IF;
  -- Only the worker's step tells the approvers, so what a sealed insert says about it is never kept (E5, #4180): a row of a grant starts not told, whatever the caller wrote, and cannot silence its own notice.
  NEW.approvers_told_at := NULL;
  -- The client and coworker the card names come from the grant's own record, never what the caller passed.
  SELECT g.client_name, g.client_host, g.user_id, g.coworker
    INTO v_name, v_host, v_user, v_coworker
  FROM ludy_kernel.agent_grant g
  WHERE g.org_id = NEW.org_id AND g.id = NEW.requested_by_grant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MCP_GRANT_INVALID' USING ERRCODE = '28000';
  END IF;
  -- The grant stands at the moment of the insert (not revoked or expired, its grantor still an owner or admin, the org active and not stopped by a kill switch): the one gate every entry uses.
  IF NOT ludy_kernel.mcp_grant_standing(NEW.requested_by_grant, NEW.org_id, v_user) THEN
    RAISE EXCEPTION 'MCP_GRANT_INVALID' USING ERRCODE = '28000';
  END IF;
  NEW.mcp_client_name := pg_catalog.left(v_name, 120);
  NEW.mcp_client_host := pg_catalog.left(v_host, 253);
  NEW.mcp_coworker := v_coworker;
  -- The title is the database's too: built from the grant's own client name (control and direction characters taken out) and the kind the catalog fixed, never from what the caller passed.
  -- Every format character (Cf: the soft hyphen, the Arabic marks, the zero-width and direction marks and isolates, the word joiners and invisible operators, the byte order mark, the tag characters), every line and
  -- paragraph separator and control character, and every quote character are taken out of the name first, so it can neither reorder the text around it nor close the quote early and read as Ludy's own words.
  NEW.title := pg_catalog.left('Ứng dụng AI “' || pg_catalog.btrim(pg_catalog.regexp_replace(
    pg_catalog.regexp_replace(NEW.mcp_client_name, '[\u00ad\u0600-\u0605\u061c\u06dd\u070f\u08e2\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\U000e0001\U000e0020-\U000e007f"''`´“”„‟‘’‚‛«»‹›「」『』]+', '', 'g'),
    '[[:cntrl:]]+', ' ', 'g')) || '” đề xuất: ' || NEW.kind, 300);
  -- Inserts of one org queue here (the per-grant cap and the org's both count under it), so two calls, of one grant or of two, never both see room for one more.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('mcp_proposal:' || NEW.org_id::text, 3858));
  SELECT pg_catalog.count(*) FILTER (WHERE p.requested_by_grant = NEW.requested_by_grant), pg_catalog.count(*) INTO v_grant, v_org
  FROM ludy_kernel.proposal p WHERE p.org_id = NEW.org_id AND p.requested_by_grant IS NOT NULL AND p.status = 'pending';
  IF v_grant >= 20 OR v_org >= 100 THEN
    RAISE EXCEPTION 'MCP_PROPOSAL_CAP' USING ERRCODE = '54000';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_proposal_cap() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mcp_proposal_cap() FROM %I', v_role);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- mcp_grant_coworkers: read coworker links of the same grants mcp_grant_list() returns
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_grant_coworkers()
RETURNS TABLE (id uuid, coworker text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_all boolean;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT m.role IN ('owner', 'admin') INTO v_all
  FROM ludy_kernel.tenant_member m
  WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_all IS NULL THEN
    RAISE EXCEPTION 'MCP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT g.id, g.coworker
  FROM ludy_kernel.agent_grant g
  WHERE g.org_id = v_org
    AND (v_all OR g.user_id = v_user)
    AND g.expires_at > pg_catalog.now() - interval '30 days'
    AND (g.revoked_at IS NULL OR g.revoked_at > pg_catalog.now() - interval '30 days')
  ORDER BY g.created_at DESC, g.id DESC
  LIMIT 200;
END $$;

-- ---------------------------------------------------------------------------
-- mcp_grant_set_coworker: owner/admin-only update of coworker on a live company grant
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_grant_set_coworker(p_grant_id uuid, p_coworker text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_kind text;
  v_revoked timestamptz;
  v_expires timestamptz;
  v_updated integer;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
    JOIN ludy_kernel.user_account u ON u.id = m.user_id AND u.disabled_at IS NULL
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
    FOR SHARE OF m, t, u
  ) OR ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
    SELECT 1 FROM ludy_kernel.kill_switch k WHERE k.org_id = v_org AND k.scope = 'org' AND k.released_at IS NULL
  ) THEN
    RAISE EXCEPTION 'MCP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_grant_id IS NULL
     OR (p_coworker IS NOT NULL AND NOT (p_coworker = ANY (ARRAY['gm', 'finance', 'sales', 'marketing']::text[]))) THEN
    RAISE EXCEPTION 'MCP_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT g.kind, g.revoked_at, g.expires_at
    INTO v_kind, v_revoked, v_expires
  FROM ludy_kernel.agent_grant g
  WHERE g.org_id = v_org AND g.id = p_grant_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF v_kind <> 'company' THEN
    RAISE EXCEPTION 'MCP_GRANT_NOT_COMPANY' USING ERRCODE = '42501';
  END IF;
  IF v_revoked IS NOT NULL OR v_expires <= pg_catalog.clock_timestamp() THEN
    RETURN false;
  END IF;
  UPDATE ludy_kernel.agent_grant g
  SET coworker = p_coworker
  WHERE g.org_id = v_org
    AND g.id = p_grant_id
    AND g.kind = 'company'
    AND g.revoked_at IS NULL
    AND g.expires_at > pg_catalog.clock_timestamp();
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END $$;

-- ---------------------------------------------------------------------------
-- mcp_pairing_issue_coworker & mcp_pairing_redeem: optional owner/admin coworker link on pairing codes
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_pairing_issue_coworker(p_code_hash bytea, p_label text, p_coworker text)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_label text := pg_catalog.btrim(p_label);
  v_live integer;
  v_added integer;
  v_end timestamptz := pg_catalog.clock_timestamp() + interval '10 minutes';
  v_payload jsonb;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
    JOIN ludy_kernel.user_account u ON u.id = m.user_id AND u.disabled_at IS NULL
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
    FOR SHARE OF m, t, u
  ) OR ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
    SELECT 1 FROM ludy_kernel.kill_switch k WHERE k.org_id = v_org AND k.scope = 'org' AND k.released_at IS NULL
  ) THEN
    RAISE EXCEPTION 'MCP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_code_hash IS NULL OR pg_catalog.octet_length(p_code_hash) <> 32
     OR v_label IS NULL OR pg_catalog.char_length(v_label) NOT BETWEEN 1 AND 120
     OR (p_coworker IS NOT NULL AND NOT (p_coworker = ANY (ARRAY['gm', 'finance', 'sales', 'marketing']::text[]))) THEN
    RAISE EXCEPTION 'MCP_INVALID' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('mcp_pairing_issue:' || v_org::text, 0));
  SELECT pg_catalog.count(*)::integer INTO v_live FROM ludy_kernel.oauth_record o
  WHERE o.model = 'PairingCode' AND o.consumed_at IS NULL AND o.expires_at > pg_catalog.clock_timestamp() AND o.payload ->> 'orgId' = v_org::text;
  IF v_live >= 5 THEN
    RAISE EXCEPTION 'MCP_TOO_MANY' USING ERRCODE = '22023';
  END IF;
  DELETE FROM ludy_kernel.oauth_record o
  WHERE (o.model, o.key_hash) IN (
    SELECT x.model, x.key_hash FROM ludy_kernel.oauth_record x
    WHERE x.model = 'PairingCode' AND x.expires_at < pg_catalog.clock_timestamp() - interval '1 day' LIMIT 50);
  v_payload := pg_catalog.jsonb_build_object('orgId', v_org, 'userId', v_user, 'label', v_label, 'scopes', pg_catalog.jsonb_build_array('ludy.read'));
  IF p_coworker IS NOT NULL THEN
    v_payload := v_payload || pg_catalog.jsonb_build_object('coworker', p_coworker);
  END IF;
  INSERT INTO ludy_kernel.oauth_record (model, key_hash, payload, expires_at)
  VALUES ('PairingCode', p_code_hash, v_payload, v_end)
  ON CONFLICT (model, key_hash) DO NOTHING;
  GET DIAGNOSTICS v_added = ROW_COUNT;
  IF v_added <> 1 THEN
    RAISE EXCEPTION 'MCP_INVALID' USING ERRCODE = '22023';
  END IF;
  RETURN v_end;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_pairing_redeem(p_code_hash bytea, p_token_hash bytea)
RETURNS TABLE (grant_id uuid, org_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_payload jsonb;
  v_made timestamptz;
  v_org uuid;
  v_user uuid;
  v_label text;
  v_coworker text;
  v_oauth text := 'pairing-' || pg_catalog.gen_random_uuid()::text;
  v_client text;
  v_end timestamptz := pg_catalog.clock_timestamp() + interval '30 days';
  v_id uuid;
  v_added integer;
  v_audit jsonb;
BEGIN
  IF p_code_hash IS NULL OR pg_catalog.octet_length(p_code_hash) <> 32 OR p_token_hash IS NULL OR pg_catalog.octet_length(p_token_hash) <> 32 THEN
    RETURN;
  END IF;
  UPDATE ludy_kernel.oauth_record o SET consumed_at = pg_catalog.clock_timestamp()
  WHERE o.model = 'PairingCode' AND o.key_hash = p_code_hash AND o.consumed_at IS NULL AND o.expires_at > pg_catalog.clock_timestamp()
  RETURNING o.payload, o.created_at INTO v_payload, v_made;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_org := (v_payload ->> 'orgId')::uuid;
  v_user := (v_payload ->> 'userId')::uuid;
  v_label := v_payload ->> 'label';
  v_coworker := v_payload ->> 'coworker';
  IF v_coworker IS NOT NULL AND NOT (v_coworker = ANY (ARRAY['gm', 'finance', 'sales', 'marketing']::text[])) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
    JOIN ludy_kernel.user_account u ON u.id = m.user_id AND u.disabled_at IS NULL
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin') AND m.created_at <= v_made
    FOR SHARE OF m, t, u
  ) OR ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
    SELECT 1 FROM ludy_kernel.kill_switch k WHERE k.org_id = v_org AND k.scope = 'org' AND k.released_at IS NULL
  ) THEN
    RETURN;
  END IF;
  v_client := 'pairing:' || pg_catalog.substr(v_oauth, 9);
  INSERT INTO ludy_kernel.agent_grant (org_id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, coworker)
  VALUES (v_org, v_user, v_client, v_label, 'pairing-code', ARRAY['ludy.read']::text[], v_oauth, pg_catalog.clock_timestamp(), v_end, v_user, 'company', v_coworker)
  RETURNING id INTO v_id;
  INSERT INTO ludy_kernel.oauth_record (model, key_hash, payload, grant_id, expires_at)
  VALUES ('PairingToken', p_token_hash,
          pg_catalog.jsonb_build_object('grantId', v_id, 'orgId', v_org, 'userId', v_user, 'clientId', v_client, 'scopes', pg_catalog.jsonb_build_array('ludy.read')),
          v_oauth, v_end)
  ON CONFLICT (model, key_hash) DO NOTHING;
  GET DIAGNOSTICS v_added = ROW_COUNT;
  IF v_added <> 1 THEN
    RAISE EXCEPTION 'MCP_INVALID' USING ERRCODE = '22023';
  END IF;
  v_audit := pg_catalog.jsonb_build_object('mcpPairing', true, 'mcpGrant', v_id, 'mcpClient', v_client, 'mcpClientName', v_label, 'issuedBy', v_user);
  IF v_coworker IS NOT NULL THEN
    v_audit := v_audit || pg_catalog.jsonb_build_object('mcpCoworker', v_coworker);
  END IF;
  INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
  VALUES (v_org, 'system', NULL, 'kernel.mcp.pairing_redeem', ludy_kernel.uuid_v7(), 'ok', 'agent_grant', v_id,
          pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_id::text, 'UTF8')), 'hex'),
          v_audit);
  RETURN QUERY SELECT v_id, v_org, v_end;
END $$;

-- ---------------------------------------------------------------------------
-- Grants: API login alone (ludy_app), nothing to PUBLIC or any other role
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  ludy_kernel.mcp_grant_coworkers(),
  ludy_kernel.mcp_grant_set_coworker(uuid, text),
  ludy_kernel.mcp_pairing_issue_coworker(bytea, text, text),
  ludy_kernel.mcp_pairing_redeem(bytea, bytea)
FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_kernel.mcp_grant_coworkers(), ludy_kernel.mcp_grant_set_coworker(uuid, text), ludy_kernel.mcp_pairing_issue_coworker(bytea, text, text), ludy_kernel.mcp_pairing_redeem(bytea, bytea) FROM %I',
      v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION
  ludy_kernel.mcp_grant_coworkers(),
  ludy_kernel.mcp_grant_set_coworker(uuid, text),
  ludy_kernel.mcp_pairing_issue_coworker(bytea, text, text),
  ludy_kernel.mcp_pairing_redeem(bytea, bytea)
TO ludy_app;
