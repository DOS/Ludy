-- SPDX-License-Identifier: AGPL-3.0-only
-- Multiple sales pipelines per org (issue #11938, Wave C4, CRM-2, Step 1):
--   - ludy_crm.pipeline: up to 5 active pipelines per org (archived_at IS NULL), one immutable default pipeline
--     per org, composite PK (org_id, id), tenant RLS, archive/immutability/limit guards.
--   - ludy_crm.pipeline_stage.pipeline_id: backfilled to each org's default pipeline, NOT NULL, composite FK
--     (org_id, pipeline_id) ON DELETE RESTRICT, per-pipeline deferred position uniqueness and terminal stage uniqueness.
--   - aa_pipeline_stage_default_pipeline (SECURITY INVOKER): fills missing pipeline_id with the org's default
--     pipeline (deferring cross-org/no-context inserts to RLS 42501), blocks changing pipeline_id on UPDATE, blocks
--     agent inserts into non-default or archived pipelines, and blocks inserting stages into archived pipelines.
--   - z_deal_active_pipeline_guard (SECURITY INVOKER): rejects inserting or moving deals into archived pipelines.
--   - Restates ludy_kernel.mcp_write_row_ok (from 20270602050000_ludy_social_listening.sql) allowing INSERT-only
--     creation of the exact default pipeline under mcp_engage_write (zero UPDATE/DELETE).
--   - Restates ludy_kernel.org_purge (from 20270605070000_ludy_sign_envelope_change_request.sql) deleting
--     ludy_crm.pipeline strictly after ludy_crm.pipeline_stage.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_crm.pipeline table, indexes, and tenant RLS
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.pipeline (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  name text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 60 AND name = pg_catalog.btrim(name)),
  is_default boolean NOT NULL DEFAULT false,
  -- 1 upward, in display order. No upper bound here so invariant probes and future cap changes stay migration-free;
  -- the 5-active-pipeline cap is enforced on active (archived_at IS NULL) rows in z_pipeline_write_guard.
  position smallint NOT NULL CHECK (position >= 1),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CHECK (NOT (is_default AND archived_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS pipeline_default_uq
  ON ludy_crm.pipeline (org_id)
  WHERE is_default;

CREATE INDEX IF NOT EXISTS pipeline_org_position_idx
  ON ludy_crm.pipeline (org_id, position, id);

-- migration-lint: cross-module #11938 apply standard tenant RLS and agent_write_guard to ludy_crm.pipeline
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.pipeline');

-- ============================================================================
-- 2. Add pipeline_id to ludy_crm.pipeline_stage, backfill default pipelines,
--    and move stage uniqueness & composite FK to (org_id, pipeline_id)
-- ============================================================================
ALTER TABLE ludy_crm.pipeline_stage
  ADD COLUMN IF NOT EXISTS pipeline_id uuid;

INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
SELECT DISTINCT src.org_id, 'Quy trình bán hàng', true, 1
FROM (
  SELECT org_id FROM ludy_crm.pipeline_stage
  UNION
  SELECT org_id FROM ludy_crm.deal
) src
WHERE NOT EXISTS (
  SELECT 1
  FROM ludy_crm.pipeline p
  WHERE p.org_id = src.org_id
    AND p.is_default = true
)
ON CONFLICT (org_id) WHERE is_default DO NOTHING;

UPDATE ludy_crm.pipeline_stage s
SET pipeline_id = p.id
FROM ludy_crm.pipeline p
WHERE p.org_id = s.org_id
  AND p.is_default = true
  AND s.pipeline_id IS NULL;

ALTER TABLE ludy_crm.pipeline_stage
  ALTER COLUMN pipeline_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS pipeline_stage_pipeline_position_idx
  ON ludy_crm.pipeline_stage (org_id, pipeline_id, position, id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.pipeline_stage'::regclass
      AND conname = 'pipeline_stage_pipeline_fk'
  ) THEN
    ALTER TABLE ludy_crm.pipeline_stage
      ADD CONSTRAINT pipeline_stage_pipeline_fk
      FOREIGN KEY (org_id, pipeline_id)
      REFERENCES ludy_crm.pipeline (org_id, id)
      ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.pipeline_stage'::regclass
      AND conname = 'pipeline_stage_position_uq'
      AND pg_catalog.pg_get_constraintdef(oid) LIKE '%pipeline_id%'
  ) THEN
    ALTER TABLE ludy_crm.pipeline_stage
      DROP CONSTRAINT IF EXISTS pipeline_stage_position_uq;
    ALTER TABLE ludy_crm.pipeline_stage
      ADD CONSTRAINT pipeline_stage_position_uq
      UNIQUE (org_id, pipeline_id, position)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ludy_crm'
      AND c.relname = 'pipeline_stage_terminal_uq'
      AND pg_catalog.pg_get_indexdef(i.indexrelid) LIKE '%pipeline_id%'
  ) THEN
    DROP INDEX IF EXISTS ludy_crm.pipeline_stage_terminal_uq;
    CREATE UNIQUE INDEX pipeline_stage_terminal_uq
      ON ludy_crm.pipeline_stage (org_id, pipeline_id, kind)
      WHERE kind IN ('won', 'lost');
  END IF;
END $$;

-- ============================================================================
-- 3. Guards on ludy_crm.pipeline (immutability, active cap <= 5, archive safety)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_crm.pipeline_write_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_is_bypass boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF v_ctx_org IS NOT NULL AND NEW.org_id IS DISTINCT FROM v_ctx_org THEN
      RETURN NEW;
    END IF;
    IF v_ctx_org IS NULL THEN
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
      ) OR EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
        WHERE n.nspname = 'ludy_crm' AND c.relname = 'pipeline' AND r.rolname = current_user
      ) INTO v_is_bypass;
      IF NOT v_is_bypass THEN
        RETURN NEW;
      END IF;
    END IF;
    IF NEW.archived_at IS NULL THEN
      PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_crm.pipeline:' || NEW.org_id::text, 0));
      IF (
        SELECT pg_catalog.count(*)
        FROM ludy_crm.pipeline p
        WHERE p.org_id = NEW.org_id
          AND p.archived_at IS NULL
      ) >= 5 THEN
        RAISE EXCEPTION 'PIPELINE_LIMIT_REACHED' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: defer cross-org org_id moves to RLS WITH CHECK (rls-matrix asserts RLS_DENIED).
  IF (
       NOT (v_ctx_org IS NOT NULL AND NEW.org_id IS DISTINCT FROM v_ctx_org)
       AND NEW.org_id IS DISTINCT FROM OLD.org_id
     )
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.is_default IS DISTINCT FROM OLD.is_default
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'PIPELINE_IMMUTABLE' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_crm.pipeline:' || OLD.org_id::text, 0));
    IF OLD.is_default THEN
      RAISE EXCEPTION 'PIPELINE_DEFAULT_CANNOT_ARCHIVE' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_crm.pipeline p
      WHERE p.org_id = OLD.org_id
        AND p.id <> OLD.id
        AND p.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'PIPELINE_LAST_ACTIVE' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s
        ON s.org_id = d.org_id
       AND s.id = d.stage_id
      WHERE d.org_id = OLD.org_id
        AND s.pipeline_id = OLD.id
        AND s.kind = 'open'
    ) THEN
      RAISE EXCEPTION 'PIPELINE_HAS_OPEN_DEALS' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_crm.pipeline:' || OLD.org_id::text, 0));
    IF (
      SELECT pg_catalog.count(*)
      FROM ludy_crm.pipeline p
      WHERE p.org_id = OLD.org_id
        AND p.id <> OLD.id
        AND p.archived_at IS NULL
    ) >= 5 THEN
      RAISE EXCEPTION 'PIPELINE_LIMIT_REACHED' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.pipeline_write_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_pipeline_write_guard ON ludy_crm.pipeline;
CREATE TRIGGER z_pipeline_write_guard
  BEFORE INSERT OR UPDATE ON ludy_crm.pipeline
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.pipeline_write_guard();

-- ============================================================================
-- 4. Default-pipeline auto-fill, immutability, and agent boundary trigger on
--    ludy_crm.pipeline_stage (SECURITY INVOKER, sorted before agent_write_guard)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_crm.pipeline_stage_default_pipeline() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_is_bypass boolean := false;
  v_pipeline_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF v_ctx_org IS NOT NULL AND NEW.org_id IS DISTINCT FROM v_ctx_org THEN
      RETURN NEW;
    END IF;
    IF NEW.pipeline_id IS DISTINCT FROM OLD.pipeline_id THEN
      RAISE EXCEPTION 'PIPELINE_STAGE_PIPELINE_IMMUTABLE' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- INSERT: never raise custom errors on cross-org or no-context non-bypass inserts so RLS WITH CHECK returns 42501.
  IF v_ctx_org IS NOT NULL AND NEW.org_id IS DISTINCT FROM v_ctx_org THEN
    IF NEW.pipeline_id IS NULL THEN
      NEW.pipeline_id := '00000000-0000-0000-0000-000000000000'::uuid;
    END IF;
    RETURN NEW;
  END IF;

  IF v_ctx_org IS NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
    ) OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE n.nspname = 'ludy_crm' AND c.relname = 'pipeline_stage' AND r.rolname = current_user
    ) INTO v_is_bypass;
    IF NOT v_is_bypass THEN
      IF NEW.pipeline_id IS NULL THEN
        NEW.pipeline_id := '00000000-0000-0000-0000-000000000000'::uuid;
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.pipeline_id IS NULL THEN
    SELECT p.id
    INTO v_pipeline_id
    FROM ludy_crm.pipeline p
    WHERE p.org_id = NEW.org_id
      AND p.is_default = true
    LIMIT 1;

    IF v_pipeline_id IS NULL THEN
      INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
      VALUES (NEW.org_id, 'Quy trình bán hàng', true, 1)
      ON CONFLICT (org_id) WHERE is_default DO NOTHING;

      SELECT p.id
      INTO v_pipeline_id
      FROM ludy_crm.pipeline p
      WHERE p.org_id = NEW.org_id
        AND p.is_default = true
      LIMIT 1;
    END IF;

    NEW.pipeline_id := v_pipeline_id;
  END IF;

  -- Agent contexts (including sealed mcp_engage_write) may only insert stages into the org's active default pipeline.
  IF ludy_kernel.ctx_actor_type() = 'agent' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_crm.pipeline p
      WHERE p.org_id = NEW.org_id
        AND p.id = NEW.pipeline_id
        AND p.is_default = true
        AND p.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Serialize against concurrent pipeline archive under the same org-level advisory lock (shared so parallel stage writes do not contend).
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('ludy_crm.pipeline:' || NEW.org_id::text, 0));

  IF EXISTS (
    SELECT 1
    FROM ludy_crm.pipeline p
    WHERE p.org_id = NEW.org_id
      AND p.id = NEW.pipeline_id
      AND p.archived_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'PIPELINE_ARCHIVED' USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.pipeline_stage_default_pipeline()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS aa_pipeline_stage_default_pipeline ON ludy_crm.pipeline_stage;
CREATE TRIGGER aa_pipeline_stage_default_pipeline
  BEFORE INSERT OR UPDATE ON ludy_crm.pipeline_stage
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.pipeline_stage_default_pipeline();

-- ============================================================================
-- 5. Reject inserting or moving deals into archived pipelines
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_crm.deal_active_pipeline_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_is_bypass boolean := false;
BEGIN
  IF v_ctx_org IS NOT NULL AND NEW.org_id IS DISTINCT FROM v_ctx_org THEN
    RETURN NEW;
  END IF;
  IF v_ctx_org IS NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
    ) OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE n.nspname = 'ludy_crm' AND c.relname = 'deal' AND r.rolname = current_user
    ) INTO v_is_bypass;
    IF NOT v_is_bypass THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.stage_id IS DISTINCT FROM OLD.stage_id THEN
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('ludy_crm.pipeline:' || NEW.org_id::text, 0));
    IF EXISTS (
      SELECT 1
      FROM ludy_crm.pipeline_stage s
      JOIN ludy_crm.pipeline p
        ON p.org_id = s.org_id
       AND p.id = s.pipeline_id
      WHERE s.org_id = NEW.org_id
        AND s.id = NEW.stage_id
        AND p.archived_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'PIPELINE_ARCHIVED' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.deal_active_pipeline_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_deal_active_pipeline_guard ON ludy_crm.deal;
CREATE TRIGGER z_deal_active_pipeline_guard
  BEFORE INSERT OR UPDATE OF stage_id ON ludy_crm.deal
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.deal_active_pipeline_guard();

-- ============================================================================
-- 6. Restate ludy_kernel.mcp_write_row_ok verbatim from 20270602050000_ludy_social_listening.sql
--    adding default-only INSERT on ludy_crm.pipeline under mcp_engage_write
-- ============================================================================
-- migration-lint: cross-module #11938 mcp_write_row_ok restates the full engage write guard from 20270602050000_ludy_social_listening.sql to allow INSERT-only default pipeline creation under mcp_engage_write
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_write_row_ok(p_kind text, p_table text, p_op text, p_old jsonb, p_new jsonb, p_grantor uuid) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_changed text[];
BEGIN
  IF p_op NOT IN ('INSERT', 'UPDATE', 'DELETE') THEN
    RETURN false;
  END IF;
  v_changed := CASE WHEN p_op = 'UPDATE' THEN ludy_kernel.mcp_changed_columns(p_old, p_new) ELSE ARRAY[]::text[] END;
  IF p_kind = 'mcp_engage_write' THEN
    RETURN CASE
      WHEN p_table = 'ludy_kernel.conversation' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['assignee_user_id', 'status', 'resolved_at', 'resolved_by', 'party_id', 'intent', 'intent_set_by', 'intent_set_at', 'updated_at']::text[]
        AND p_new ->> 'status' IN ('new', 'pending', 'resolved')
        AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' IS NOT DISTINCT FROM p_old ->> 'resolved_by' OR p_new ->> 'resolved_by' = p_grantor::text)
        AND (p_new ->> 'intent' IS NULL OR p_new ->> 'intent' IN ('question', 'order_or_price', 'complaint', 'invoice_request', 'spam'))
        AND ((p_new ->> 'intent' IS NULL) = (p_new ->> 'intent_set_at' IS NULL))
        AND (NOT (v_changed && ARRAY['intent', 'intent_set_by', 'intent_set_at']::text[])
             OR (p_new ->> 'intent' IS NULL AND p_new ->> 'intent_set_by' IS NULL)
             OR (p_new ->> 'intent' IS NOT NULL AND p_new ->> 'intent_set_by' = p_grantor::text))
      WHEN p_table = 'ludy_kernel.conversation_note' THEN
        p_op = 'INSERT' AND p_new ->> 'author_user_id' = p_grantor::text
      WHEN p_table = 'ludy_kernel.party' THEN
        (p_op = 'INSERT'
          AND p_new ->> 'source_trust' = 'external'
          AND p_new ->> 'erased_at' IS NULL
          AND ((p_new ->> 'email' IS NULL AND p_new ->> 'email_trust' IS NULL)
               OR (p_new ->> 'email' IS NOT NULL AND p_new ->> 'email_trust' = 'unverified'))
          AND p_new ->> 'email_source_conversation_id' IS NULL
          AND ((p_new ->> 'phone' IS NULL AND p_new ->> 'phone_trust' IS NULL)
               OR (p_new ->> 'phone' IS NOT NULL AND p_new ->> 'phone_trust' = 'unverified'))
          AND p_new ->> 'phone_source_conversation_id' IS NULL)
        OR (p_op = 'UPDATE'
            AND v_changed <@ ARRAY['email', 'email_trust', 'email_source_conversation_id', 'phone', 'phone_trust', 'phone_source_conversation_id', 'version', 'updated_at', 'search']::text[]
            AND (p_new ->> 'search' IS NULL OR p_new -> 'search' IS NOT DISTINCT FROM p_old -> 'search')
            AND (p_old ->> 'version') ~ '^[0-9]+$'
            AND (p_new ->> 'version') ~ '^[0-9]+$'
            AND (p_new ->> 'version')::int = (p_old ->> 'version')::int + 1
            AND p_old ->> 'duplicate_of' IS NULL
            AND p_old ->> 'erased_at' IS NULL
            AND p_old ->> 'name' IS DISTINCT FROM 'Đã xóa theo yêu cầu'
            AND ((p_new ->> 'email' IS NOT DISTINCT FROM p_old ->> 'email'
                  AND p_new ->> 'email_trust' IS NOT DISTINCT FROM p_old ->> 'email_trust'
                  AND p_new ->> 'email_source_conversation_id' IS NOT DISTINCT FROM p_old ->> 'email_source_conversation_id')
                 OR (p_old ->> 'email' IS NULL
                     AND p_new ->> 'email' IS NOT NULL
                     AND p_new ->> 'email_trust' = 'unverified'
                     AND p_new ->> 'email_source_conversation_id' IS NOT NULL))
            AND ((p_new ->> 'phone' IS NOT DISTINCT FROM p_old ->> 'phone'
                  AND p_new ->> 'phone_trust' IS NOT DISTINCT FROM p_old ->> 'phone_trust'
                  AND p_new ->> 'phone_source_conversation_id' IS NOT DISTINCT FROM p_old ->> 'phone_source_conversation_id')
                 OR (p_old ->> 'phone' IS NULL
                     AND p_new ->> 'phone' IS NOT NULL
                     AND p_new ->> 'phone_trust' = 'unverified'
                     AND p_new ->> 'phone_source_conversation_id' IS NOT NULL))
            AND (p_new ->> 'email' IS DISTINCT FROM p_old ->> 'email' OR p_new ->> 'phone' IS DISTINCT FROM p_old ->> 'phone'))
      WHEN p_table = 'ludy_crm.booking' THEN
        p_op = 'UPDATE'
        AND p_old ->> 'calendar_event_id' IS NOT NULL
        AND (
          (v_changed <@ ARRAY['status', 'no_show_at', 'no_show_by']::text[]
           AND ((p_old ->> 'status' = 'confirmed'
                 AND p_new ->> 'status' = 'no_show'
                 AND p_new ->> 'no_show_at' IS NOT NULL
                 AND p_new ->> 'no_show_by' = p_grantor::text)
                OR (p_old ->> 'status' = 'no_show'
                    AND p_new ->> 'status' = 'confirmed'
                    AND p_new ->> 'no_show_at' IS NULL
                    AND p_new ->> 'no_show_by' IS NULL)))
          OR (v_changed <@ ARRAY['deal_id', 'deal_link_source']::text[]
              AND p_old ->> 'status' IN ('confirmed', 'cancelled', 'no_show')
              AND p_new ->> 'deal_id' IS NOT NULL
              AND p_new ->> 'deal_link_source' = 'manual')
        )
      WHEN p_table = 'ludy_crm.company_dossier' THEN
        p_op = 'UPDATE'
        AND v_changed <@ ARRAY['public_verified', 'updated_at']::text[]
        AND pg_catalog.jsonb_typeof(p_new -> 'public_verified') = 'object'
        AND ((p_new -> 'public_verified') - 'mcpResearch') IS NOT DISTINCT FROM (COALESCE(p_old -> 'public_verified', '{}'::jsonb) - 'mcpResearch')
        AND pg_catalog.jsonb_typeof((p_new -> 'public_verified') -> 'mcpResearch') = 'array'
        AND pg_catalog.jsonb_array_length((p_new -> 'public_verified') -> 'mcpResearch') BETWEEN 1 AND 50
      WHEN p_table = 'ludy_crm.pipeline' THEN
        p_op = 'INSERT'
        AND p_new ->> 'is_default' = 'true'
        AND p_new ->> 'name' = 'Quy trình bán hàng'
        AND p_new ->> 'position' = '1'
        AND p_new ->> 'archived_at' IS NULL
      WHEN p_table = 'ludy_crm.pipeline_stage' THEN
        p_op = 'INSERT' AND (p_new ->> 'name') || '|' || (p_new ->> 'kind') || '|' || (p_new ->> 'position') = ANY (ARRAY[
          'Mới|open|1', 'Đã liên hệ|open|2', 'Báo giá|open|3', 'Thương lượng|open|4', 'Thắng|won|5', 'Thua|lost|6']::text[])
      WHEN p_table = 'ludy_crm.deal' THEN
        (p_op = 'INSERT' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' = p_grantor::text AND p_new ->> 'referral_won_at' IS NULL)
        OR (p_op = 'UPDATE' AND v_changed <@ ARRAY['stage_id', 'sort_key', 'closed_at', 'lost_reason', 'referral_won_at', 'version', 'updated_by', 'updated_at']::text[]
            AND (p_new ->> 'referral_won_at' IS NOT DISTINCT FROM p_old ->> 'referral_won_at'
                 OR (p_old ->> 'referral_won_at' IS NULL AND p_old ->> 'referred_by_party_id' IS NOT NULL AND p_new ->> 'closed_at' IS NOT NULL AND p_new ->> 'lost_reason' IS NULL))
            AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND v_changed = ARRAY['sort_key']::text[])
        OR (p_op = 'UPDATE' AND p_old ->> 'actor_origin' = 'mcp' AND p_old ->> 'closed_at' IS NULL
            AND v_changed <@ ARRAY['title', 'amount', 'expected_close', 'referred_by_party_id', 'version', 'updated_by', 'updated_at']::text[]
            AND v_changed && ARRAY['title', 'amount', 'expected_close', 'referred_by_party_id']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text AND (p_new ->> 'version')::integer = (p_old ->> 'version')::integer + 1)
        OR (p_op = 'UPDATE' AND p_old ->> 'closed_at' IS NULL
            AND p_old ->> 'referred_by_party_id' IS NULL AND p_new ->> 'referred_by_party_id' IS NOT NULL
            AND v_changed <@ ARRAY['referred_by_party_id', 'version', 'updated_by', 'updated_at']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text AND (p_new ->> 'version')::integer = (p_old ->> 'version')::integer + 1)
      WHEN p_table = 'ludy_crm.deal_stage_history' THEN
        p_op = 'INSERT'
        AND p_new ->> 'deal_id' IS NOT NULL
        AND p_new ->> 'to_stage_id' IS NOT NULL
        AND p_new ->> 'changed_by' = p_grantor::text
      WHEN p_table = 'ludy_crm.deal_next_step' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['status', 'closed_reason', 'resolved_at', 'resolved_by', 'snoozed_until']::text[]
        AND p_new ->> 'status' IN ('open', 'done', 'closed') AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' = p_grantor::text)
      WHEN p_table = 'ludy_crm.dy_action_bundle' THEN
        p_op = 'INSERT'
        AND p_new ->> 'origin' = 'mcp'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'coworker' = 'sales'
        AND p_new ->> 'status' = 'pending'
        AND p_new ->> 'edited_before_approve' = 'false'
        AND p_new -> 'applied_items' = '[]'::jsonb
        AND p_new ->> 'decided_by' IS NULL
        AND p_new ->> 'decided_at' IS NULL
      WHEN p_table = 'ludy_crm.quote' THEN
        (p_op = 'INSERT' AND p_new ->> 'status' = 'draft' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND p_old ->> 'status' = 'draft' AND p_new ->> 'status' = 'draft'
            AND v_changed <@ ARRAY['valid_until', 'remarks', 'terms', 'subtotal', 'vat_amount', 'total', 'version', 'updated_by', 'updated_at']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text)
      WHEN p_table = 'ludy_email.campaign' THEN
        p_op = 'INSERT' AND p_new ->> 'status' = 'draft' AND p_new ->> 'ai_drafted' = 'true' AND p_new ->> 'revision' = '1'
        AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' IS NULL
        AND p_new ->> 'scheduled_at' IS NULL AND p_new ->> 'started_at' IS NULL AND p_new ->> 'sent_at' IS NULL AND p_new ->> 'paused_at' IS NULL
        AND p_new ->> 'pause_reason' IS NULL AND p_new ->> 'cancelled_at' IS NULL AND p_new ->> 'recipient_snapshot_done' = 'false'
        AND p_new ->> 'total_recipients' = '0' AND p_new ->> 'queued_count' = '0' AND p_new ->> 'skipped_count' = '0'
      WHEN p_table = 'ludy_email.template' THEN
        p_op = 'INSERT' AND p_new ->> 'kind' = 'campaign' AND p_new ->> 'slot' IS NULL AND p_new ->> 'ai_drafted' = 'true'
        AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'published_version' IS NULL AND p_new ->> 'archived_at' IS NULL
      WHEN p_table = 'ludy_email.consent_event' THEN
        p_op = 'INSERT'
        AND p_new ->> 'action' = 'opt_out'
        AND p_new ->> 'basis' = 'api'
        AND p_new ->> 'source' = 'chat:opt_out'
        AND p_new -> 'evidence' ->> 'channel' = 'chat'
        AND (p_new -> 'evidence' ->> 'messageId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND p_new -> 'evidence' ->> 'recordedBy' = p_grantor::text
      WHEN p_table = 'ludy_email.subscription' THEN
        (p_op = 'INSERT'
         AND p_new ->> 'status' = 'unsubscribed'
         AND p_new ->> 'operator_note' IS NULL
         AND p_new ->> 'welcome_sent_at' IS NULL)
        OR (p_op = 'UPDATE'
            AND p_new ->> 'status' = 'unsubscribed'
            AND v_changed <@ ARRAY['status', 'latest_event_id', 'updated_at']::text[])
      WHEN p_table = 'ludy_crm.quote_line' THEN
        p_op IN ('INSERT', 'DELETE')
      WHEN p_table = 'ludy_crm.sales_order_shipment' THEN
        p_op = 'INSERT'
        AND p_new ->> 'carrier' = 'ghn'
        AND p_new ->> 'status' = 'quoting'
        AND p_new ->> 'quoted_fee_vnd' ~ '^0(?:\.0+)?$'
        AND p_new ->> 'actual_fee_vnd' IS NULL
        AND p_new ->> 'tracking_code' IS NULL
        AND p_new ->> 'carrier_order_id' IS NULL
        AND p_new ->> 'expected_delivery_at' IS NULL
        AND p_new ->> 'error_code' IS NULL
        AND p_new ->> 'proposal_id' IS NULL
        AND p_new ->> 'quoted_at' IS NULL
        AND p_new ->> 'queued_at' IS NULL
        AND p_new ->> 'claimed_at' IS NULL
        AND p_new ->> 'settled_at' IS NULL
        AND p_new ->> 'pii_redacted_at' IS NULL
        AND p_new ->> 'status_at' IS NULL
        AND p_new -> 'status_history' = '[]'::jsonb
        AND p_new ->> 'cod_collected_vnd' IS NULL
        AND p_new ->> 'last_polled_at' IS NULL
        AND p_new ->> 'next_poll_after' IS NULL
        AND p_new ->> 'poll_backoff_count' = '0'
        AND p_new ->> 'created_by' = p_grantor::text
      WHEN p_table = 'ludy_crm.enrichment_external_proposal' THEN
        p_op = 'INSERT'
        AND p_new ->> 'actor_origin' = 'mcp'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'source' = 'mcp_external'
        AND p_new ->> 'connector_id' IS NULL
        AND p_new ->> 'status' = 'pending'
        AND p_new ->> 'decided_by' IS NULL
        AND p_new ->> 'decided_at' IS NULL
        AND p_new ->> 'created_by' = p_grantor::text
      WHEN p_table = 'ludy_social.listening_item' THEN
        p_op = 'INSERT'
        AND p_new ->> 'actor_origin' = 'mcp'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'ingest_channel' = 'mcp_external'
        AND p_new ->> 'source_id' IS NULL
        AND p_new ->> 'status' = 'open'
        AND p_new ->> 'sentiment' = 'unclassified'
        AND p_new ->> 'triage_source' = 'rules'
        AND p_new ->> 'decided_by' IS NULL
        AND p_new ->> 'decided_at' IS NULL
        AND p_new ->> 'ai_reply_draft' IS NULL
        AND p_new ->> 'ai_reason' IS NULL
        AND p_new ->> 'ai_triaged_at' IS NULL
        AND p_new ->> 'ai_suggest_crm_followup' = 'false'
        AND p_new ->> 'conversation_id' IS NULL
        AND p_new ->> 'party_id' IS NULL
        AND p_new ->> 'task_id' IS NULL
        AND p_new ->> 'triage_note' IS NULL
        AND p_new -> 'matched_keywords' = '[]'::jsonb
        AND p_new ->> 'created_by' = p_grantor::text
      ELSE false
    END;
  ELSIF p_kind = 'mcp_ads_draft' THEN
    RETURN CASE
      WHEN p_table = 'ludy_ads.ad_campaign_draft' THEN
        p_op = 'INSERT' AND p_new ->> 'origin' = 'ai' AND p_new ->> 'status' = 'draft' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'proposal_id' IS NULL AND p_new ->> 'approved_at' IS NULL
      ELSE false
    END;
  ELSIF p_kind = 'mcp_notes_draft_write' THEN
    RETURN CASE
      -- Create-only unpublished AI draft note for the sealed grantor (#6826, #8181): INSERT only, Uy or Dy, never edit/overwrite/delete/publish, never notebooks/meetings/todos.
      WHEN p_table = 'ludy_notes.note' THEN
        p_op = 'INSERT'
        AND p_new ->> 'author_user_id' = p_grantor::text
        AND p_new ->> 'visibility' = 'private'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'actor_origin' = 'mcp'
        AND p_new ->> 'ai_coworker' IN ('uy', 'dy')
        AND p_new ->> 'mcp_dedupe_key' IS NOT NULL
        AND p_new ->> 'notebook_id' IS NULL
        AND p_new ->> 'source_meeting_id' IS NULL
        AND p_new ->> 'pinned' = 'false'
        AND p_new ->> 'archived_at' IS NULL
        AND p_new ->> 'deleted_at' IS NULL
        AND p_new ->> 'revision' = '1'
      ELSE false
    END;
  END IF;
  RETURN false;
END $$;
-- migration-lint: cross-module #11938 restated mcp_write_row_ok EXECUTE matrix: revoke from all non-owner roles
REVOKE ALL ON FUNCTION ludy_kernel.mcp_write_row_ok(text, text, text, jsonb, jsonb, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ============================================================================
-- 7. Restate ludy_kernel.org_purge(integer) verbatim from 20270605070000_ludy_sign_envelope_change_request.sql
--    deleting ludy_crm.pipeline strictly after ludy_crm.pipeline_stage
-- ============================================================================
-- migration-lint: cross-module #11938 org_purge restates the full cross-module table list from 20270605070000_ludy_sign_envelope_change_request.sql to delete ludy_crm.pipeline strictly after ludy_crm.pipeline_stage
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
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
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
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_change_request',
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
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
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page', 'ludy_social.brand_voice',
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
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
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
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, external_agent_id)
  SELECT e.org_id, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org AND e.coworker_key = 'gm' AND e.external_agent_id IS NOT NULL
  ON CONFLICT (org_id, external_agent_id) DO NOTHING;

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
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys;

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

-- migration-lint: cross-module #11938 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #11938 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11938 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11938 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
