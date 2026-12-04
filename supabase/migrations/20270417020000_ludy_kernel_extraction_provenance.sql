-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (issue #2802, follow-up of #2519):
-- 1. Extraction provenance bit (`recorded_by_system`) so system-actor auto-confirm only accepts extraction rows
--    recorded by the worker's system context, never rows inserted directly by a tenant user session.
-- 2. Tamper-resistant per-org map of human-confirmed `(platform, profileVersion)` pairs on `ludy_kernel.tenant.marketplace_confirmed_profiles`,
--    updated solely by `audit_event_marketplace_confirm()` when `finance.marketplace.confirm` commits as an importing user
--    (`owner`, `admin`, or `member`) in the same transaction as `kernel.extraction.statement_state`, tied to the staged
--    and imported extractions and the report's orders in `ludy_finance`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.extraction
  ADD COLUMN IF NOT EXISTS recorded_by_system boolean NOT NULL DEFAULT false;

GRANT UPDATE (recorded_by_system) ON ludy_kernel.extraction TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_kernel.extraction_provenance_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.recorded_by_system IS DISTINCT FROM OLD.recorded_by_system THEN
      IF NOT (
        OLD.status = 'pending'
        AND NEW.status IN ('done', 'failed')
        AND NOT OLD.recorded_by_system
        AND NEW.recorded_by_system
        AND (
          COALESCE(v_staff, false)
          OR (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_org_id() = NEW.org_id)
        )
      ) THEN
        RAISE EXCEPTION 'EXTRACTION_IMMUTABLE' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NOT NEW.recorded_by_system THEN
    RETURN NEW;
  END IF;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id THEN
    RAISE EXCEPTION 'EXTRACTION_SYSTEM_ONLY' USING ERRCODE = '42501',
      DETAIL = 'only the extraction system context may mark ludy_kernel.extraction.recorded_by_system';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.extraction_provenance_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS extraction_provenance_guard ON ludy_kernel.extraction;
CREATE TRIGGER extraction_provenance_guard
  BEFORE INSERT OR UPDATE OF recorded_by_system, status ON ludy_kernel.extraction
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.extraction_provenance_guard();
ALTER TABLE ludy_kernel.extraction ENABLE ALWAYS TRIGGER extraction_provenance_guard;

ALTER TABLE ludy_kernel.tenant
  ADD COLUMN IF NOT EXISTS marketplace_confirmed_profiles jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Runs SECURITY INVOKER so CURRENT_USER is the direct caller (ludy_app / ludy_worker fail 42501) unless invoked from
-- the table-owner SECURITY DEFINER trigger audit_event_marketplace_confirm() or staff migration.
CREATE OR REPLACE FUNCTION ludy_kernel.tenant_marketplace_profiles_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_privileged boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.marketplace_confirmed_profiles IS NOT DISTINCT FROM '{}'::jsonb THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.marketplace_confirmed_profiles IS NOT DISTINCT FROM OLD.marketplace_confirmed_profiles THEN
    RETURN NEW;
  END IF;
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_privileged
  FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER;
  IF COALESCE(v_privileged, false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'MARKETPLACE_PROFILE_PROOF_IMMUTABLE' USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.tenant_marketplace_profiles_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS tenant_marketplace_profiles_guard ON ludy_kernel.tenant;
CREATE TRIGGER tenant_marketplace_profiles_guard
  BEFORE INSERT OR UPDATE OF marketplace_confirmed_profiles ON ludy_kernel.tenant
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.tenant_marketplace_profiles_guard();
ALTER TABLE ludy_kernel.tenant ENABLE ALWAYS TRIGGER tenant_marketplace_profiles_guard;

CREATE OR REPLACE FUNCTION ludy_kernel.audit_event_marketplace_confirm()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_file_text text;
  v_staged_text text;
  v_ext_text text;
  v_entity_text text;
  v_platform text;
  v_profile text;
  v_file_id uuid;
  v_staged_id uuid;
  v_ext_id uuid;
  v_entity_id uuid;
  v_staged_entity_id uuid;
  v_file_sha text;
  v_existing jsonb;
  v_staged_lines jsonb;
  v_imported_ver integer;
  v_staged_ver integer;
  v_line_count integer;
  v_new_lines integer;
  v_updated_lines integer;
  v_dup_lines integer;
  v_matched_lines integer;
  v_matched_new integer;
  v_matched_updated integer;
  v_matched_distinct_updated integer;
  v_matched_dup integer;
BEGIN
  IF NEW.command IS DISTINCT FROM 'finance.marketplace.confirm'
     OR NEW.outcome IS DISTINCT FROM 'ok'
     OR NEW.actor_type IS DISTINCT FROM 'user'
     OR NEW.actor_id IS NULL
     OR pg_catalog.jsonb_typeof(NEW.detail) IS DISTINCT FROM 'object' THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = NEW.org_id AND m.user_id = NEW.actor_id AND m.role IN ('owner', 'admin', 'member')
  ) THEN
    RETURN NULL;
  END IF;
  v_file_text := pg_catalog.lower(NEW.detail ->> 'fileId');
  v_staged_text := pg_catalog.lower(NEW.detail ->> 'stagedExtractionId');
  v_entity_text := pg_catalog.lower(NEW.detail ->> 'legalEntityId');
  v_platform := NEW.detail ->> 'platform';
  v_profile := NEW.detail ->> 'profileVersion';
  IF v_file_text IS NULL OR v_file_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR v_staged_text IS NULL OR v_staged_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR v_platform NOT IN ('shopee', 'tiktok_shop', 'lazada')
     OR v_profile IS NULL OR pg_catalog.length(v_profile) NOT BETWEEN 1 AND 100 THEN
    RETURN NULL;
  END IF;
  IF NOT (COALESCE(NEW.detail ->> 'newLines', '0') ~ '^(0|[1-9][0-9]{0,8})$'
     AND COALESCE(NEW.detail ->> 'updatedLines', '0') ~ '^(0|[1-9][0-9]{0,8})$'
     AND COALESCE(NEW.detail ->> 'duplicateLines', '0') ~ '^(0|[1-9][0-9]{0,8})$') THEN
    RETURN NULL;
  END IF;
  v_new_lines := COALESCE((NEW.detail ->> 'newLines')::integer, 0);
  v_updated_lines := COALESCE((NEW.detail ->> 'updatedLines')::integer, 0);
  v_dup_lines := COALESCE((NEW.detail ->> 'duplicateLines')::integer, 0);
  SELECT t.marketplace_confirmed_profiles INTO v_existing
  FROM ludy_kernel.tenant t
  WHERE t.org_id = NEW.org_id;
  IF NOT FOUND OR COALESCE(v_existing -> v_platform, '[]'::jsonb) ? v_profile THEN
    RETURN NULL;
  END IF;
  v_file_id := v_file_text::uuid;
  v_staged_id := v_staged_text::uuid;
  SELECT pg_catalog.lower(a.detail ->> 'extractionId') INTO v_ext_text
  FROM ludy_kernel.audit_event a
  WHERE a.org_id = NEW.org_id
    AND a.command = 'kernel.extraction.statement_state'
    AND a.outcome = 'ok'
    AND a.actor_type = 'user'
    AND a.actor_id = NEW.actor_id
    AND a.occurred_at = NEW.occurred_at
    AND a.target_type = 'kernel.file'
    AND a.target_id = v_file_id
    AND a.detail ->> 'state' = 'imported'
    AND pg_catalog.lower(a.detail ->> 'stagedExtractionId') = v_staged_text
    AND a.detail ->> 'platform' = v_platform
    AND a.detail ->> 'profileVersion' = v_profile
  ORDER BY a.id DESC
  LIMIT 1;
  IF v_ext_text IS NULL OR v_ext_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NULL;
  END IF;
  v_ext_id := v_ext_text::uuid;
  SELECT x.version INTO v_imported_ver
  FROM ludy_kernel.extraction x
  WHERE x.org_id = NEW.org_id
    AND x.id = v_ext_id
    AND x.file_id = v_file_id
    AND x.recorded_by_system = false
    AND x.method = 'unsupported'
    AND x.status = 'done'
    AND x.result ->> 'kind' = 'marketplace_orders'
    AND x.result -> 'summary' ->> 'state' = 'imported'
    AND x.result -> 'summary' ->> 'platform' = v_platform
    AND x.result -> 'summary' ->> 'profileVersion' = v_profile
    AND x.result -> 'summary' ->> 'newLines' = v_new_lines::text
    AND x.result -> 'summary' ->> 'duplicateLines' = (v_updated_lines + v_dup_lines)::text;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT s.version, s.legal_entity_id, s.result -> 'lines'
  INTO v_staged_ver, v_staged_entity_id, v_staged_lines
  FROM ludy_kernel.extraction s
  WHERE s.org_id = NEW.org_id
    AND s.id = v_staged_id
    AND s.file_id = v_file_id
    AND s.id <> v_ext_id
    AND s.recorded_by_system = true
    AND s.method = 'unsupported'
    AND s.status = 'done'
    AND s.result ->> 'kind' = 'marketplace_orders'
    AND s.result -> 'summary' ->> 'state' = 'staged'
    AND s.result -> 'summary' ->> 'platform' = v_platform
    AND s.result -> 'summary' ->> 'profileVersion' = v_profile
    AND pg_catalog.jsonb_typeof(s.result -> 'lines') = 'array';
  IF NOT FOUND OR v_staged_ver IS DISTINCT FROM v_imported_ver - 1 THEN
    RETURN NULL;
  END IF;
  v_line_count := pg_catalog.jsonb_array_length(v_staged_lines);
  IF v_line_count <= 0 OR v_new_lines + v_updated_lines + v_dup_lines <> v_line_count THEN
    RETURN NULL;
  END IF;
  IF v_staged_entity_id IS NOT NULL THEN
    v_entity_id := v_staged_entity_id;
  ELSIF v_entity_text IS NOT NULL AND v_entity_text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT e.id INTO v_entity_id
    FROM ludy_kernel.legal_entity e
    WHERE e.org_id = NEW.org_id
      AND e.id = v_entity_text::uuid
      AND (
        e.is_default
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = NEW.org_id
            AND ra.user_id = NEW.actor_id
            AND ra.legal_entity_id = e.id
        )
        OR (
          SELECT pg_catalog.count(*) FROM ludy_kernel.legal_entity e2 WHERE e2.org_id = NEW.org_id
        ) = 1
      );
  END IF;
  IF v_entity_id IS NULL THEN
    SELECT e.id INTO v_entity_id
    FROM ludy_kernel.legal_entity e
    WHERE e.org_id = NEW.org_id
      AND e.is_default
    LIMIT 1;
  END IF;
  IF v_entity_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT f.sha256 INTO v_file_sha
  FROM ludy_kernel.file f
  WHERE f.org_id = NEW.org_id AND f.id = v_file_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT
    pg_catalog.count(*)::integer,
    pg_catalog.count(*) FILTER (WHERE col.source_sha256 = v_file_sha)::integer,
    pg_catalog.count(*) FILTER (WHERE col.source_sha256 IS DISTINCT FROM v_file_sha AND col.updated_at = NEW.occurred_at)::integer,
    pg_catalog.count(DISTINCT col.id) FILTER (WHERE col.source_sha256 IS DISTINCT FROM v_file_sha AND col.updated_at = NEW.occurred_at)::integer,
    pg_catalog.count(*) FILTER (
      WHERE col.source_sha256 IS DISTINCT FROM v_file_sha
        AND col.updated_at IS DISTINCT FROM NEW.occurred_at
        AND (
          elem ->> 'stage' = 'unknown'
          OR (
            col.stage <> 'unknown'
            AND (
              (col.stage = elem ->> 'stage' AND NOT (col.stage = 'shipped' AND NOT col.lost_parcel AND COALESCE(elem ->> 'lostParcel', 'false') = 'true'))
              OR col.stage IN ('cancelled', 'returned')
              OR (col.stage = 'completed' AND elem ->> 'stage' <> 'returned')
              OR (col.stage = 'shipped' AND elem ->> 'stage' = 'placed')
              OR (col.stage = 'shipped' AND col.lost_parcel AND elem ->> 'stage' = 'cancelled')
            )
          )
        )
        AND NOT (
          col.stage = 'completed'
          AND COALESCE(elem ->> 'stage', '') = 'completed'
          AND col.delivered_at IS NULL
          AND elem ->> 'deliveredAt' IS NOT NULL
        )
    )::integer
  INTO v_matched_lines, v_matched_new, v_matched_updated, v_matched_distinct_updated, v_matched_dup
  FROM pg_catalog.jsonb_array_elements(v_staged_lines) AS elem
  JOIN ludy_finance.channel_order o
    ON o.org_id = NEW.org_id
   AND o.platform = v_platform
   AND o.order_no = elem ->> 'orderNo'
   AND o.legal_entity_id = v_entity_id
  JOIN ludy_finance.channel_order_line col
    ON col.org_id = NEW.org_id
   AND col.order_id = o.id
   AND col.line_key = elem ->> 'lineKey';
  IF v_matched_lines <> v_line_count
     OR v_matched_new <> v_new_lines
     OR v_matched_updated < v_updated_lines
     OR v_matched_distinct_updated > v_updated_lines
     OR v_matched_new + v_matched_updated + v_matched_dup <> v_line_count THEN
    RETURN NULL;
  END IF;
  UPDATE ludy_kernel.tenant t
  SET marketplace_confirmed_profiles = pg_catalog.jsonb_set(
    t.marketplace_confirmed_profiles,
    ARRAY[v_platform],
    COALESCE(t.marketplace_confirmed_profiles -> v_platform, '[]'::jsonb) || pg_catalog.to_jsonb(v_profile),
    true
  )
  WHERE t.org_id = NEW.org_id
    AND NOT (COALESCE(t.marketplace_confirmed_profiles -> v_platform, '[]'::jsonb) ? v_profile);
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.audit_event_marketplace_confirm()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
