-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 36A Slice 1 (#11031): External Subcontractor / Freelancer Work Orders Engine,
-- Zero-Login Magic-Link Submission, Live Margin Roll-Up & Human-Approved Finance AP Accrual Bridge.
--   1. Creates ludy_projects.project_work_order, ludy_projects.project_work_order_submission, and
--      ludy_projects.project_work_order_attachment with composite FKs + matching leading-column
--      btree indexes, non-template guards, archive auto-revoke trigger, blob cleanup enqueue trigger,
--      apply_tenant_rls, RESTRICTIVE briefing_sealed_closed, RESTRICTIVE project_visibility,
--      RESTRICTIVE FOR SELECT limited to user/system, RESTRICTIVE owner INSERT/UPDATE/DELETE via
--      project_owner_write_allowed, and tainted = true CHECKs on external submissions & attachments.
--   2. Extends ludy_projects.public_page_org(text, text) with 'project_work_order' while preserving
--      'portal_link', 'project_intake_form', and 'project_calendar_feed'.
--   3. Adds the 4 SECURITY DEFINER public magic-link RPCs (ludy_app EXECUTE only):
--      - ludy_projects.work_order_public_view(text)
--      - ludy_projects.work_order_public_preflight_attachment(text)
--      - ludy_projects.work_order_public_record_attachment(text,uuid,text,text,integer,text,text,text)
--      - ludy_projects.work_order_public_submit(text,numeric,text,jsonb,jsonb,text,text,uuid[],text)
--   4. Restates ludy_kernel.org_purge(integer) from 20270603120000_ludy_hr_stage39c_sales_commission.sql
--      to purge the 3 work-order tables in FK-safe order and collect work-order blob storage keys.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_projects.project_work_order
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_work_order (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  task_id uuid,
  milestone_id uuid,
  vendor_party_id uuid,
  vendor_name text NOT NULL,
  vendor_kind text NOT NULL DEFAULT 'person',
  vendor_contact text,
  vendor_tax_code text,
  title text NOT NULL,
  scope_md text,
  agreed_amount numeric(18, 4) NOT NULL,
  currency text NOT NULL DEFAULT 'VND',
  vat_rate text NOT NULL DEFAULT 'KCT',
  due_on date,
  status text NOT NULL DEFAULT 'sent',
  accepted_amount numeric(18, 4),
  accepted_vat_amount numeric(18, 4),
  accepted_at timestamptz,
  accepted_by uuid,
  expense_id uuid,
  finance_proposal_id uuid,
  payable_status text NOT NULL DEFAULT 'none',
  token_hash text,
  link_expires_at timestamptz,
  link_revoked_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_work_order_scope_uq UNIQUE (org_id, project_id, id),
  CONSTRAINT project_work_order_vendor_name_ck CHECK (
    pg_catalog.char_length(pg_catalog.btrim(vendor_name)) BETWEEN 1 AND 120
  ),
  CONSTRAINT project_work_order_vendor_kind_ck CHECK (
    vendor_kind IN ('person', 'company')
  ),
  CONSTRAINT project_work_order_vendor_contact_ck CHECK (
    vendor_contact IS NULL OR pg_catalog.char_length(pg_catalog.btrim(vendor_contact)) BETWEEN 1 AND 200
  ),
  CONSTRAINT project_work_order_vendor_tax_code_ck CHECK (
    vendor_tax_code IS NULL OR pg_catalog.char_length(pg_catalog.btrim(vendor_tax_code)) BETWEEN 1 AND 32
  ),
  CONSTRAINT project_work_order_title_ck CHECK (
    pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 200
  ),
  CONSTRAINT project_work_order_scope_md_ck CHECK (
    scope_md IS NULL OR pg_catalog.char_length(scope_md) <= 8000
  ),
  CONSTRAINT project_work_order_agreed_amount_ck CHECK (agreed_amount > 0),
  CONSTRAINT project_work_order_currency_ck CHECK (
    currency IN ('VND', 'USD', 'EUR')
  ),
  CONSTRAINT project_work_order_vat_rate_ck CHECK (
    vat_rate IN ('KCT', '0%', '5%', '8%', '10%')
  ),
  CONSTRAINT project_work_order_status_ck CHECK (
    status IN ('draft', 'sent', 'submitted', 'revision_requested', 'accepted', 'cancelled')
  ),
  CONSTRAINT project_work_order_accepted_amount_ck CHECK (
    accepted_amount IS NULL OR accepted_amount > 0
  ),
  CONSTRAINT project_work_order_accepted_vat_amount_ck CHECK (
    accepted_vat_amount IS NULL OR accepted_vat_amount >= 0
  ),
  CONSTRAINT project_work_order_payable_status_ck CHECK (
    payable_status IN ('none', 'proposal_pending', 'manual_recorded')
  ),
  CONSTRAINT project_work_order_token_hash_ck CHECK (
    token_hash IS NULL OR token_hash ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT project_work_order_project_fk
    FOREIGN KEY (org_id, project_id)
    REFERENCES ludy_projects.project (org_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_work_order_task_fk
    FOREIGN KEY (org_id, project_id, task_id)
    REFERENCES ludy_projects.project_task (org_id, project_id, task_id)
    ON DELETE SET NULL (task_id),
  CONSTRAINT project_work_order_milestone_fk
    FOREIGN KEY (org_id, project_id, milestone_id)
    REFERENCES ludy_projects.project_milestone (org_id, project_id, id)
    ON DELETE SET NULL (milestone_id),
  CONSTRAINT project_work_order_vendor_party_fk
    FOREIGN KEY (org_id, vendor_party_id)
    REFERENCES ludy_kernel.party (org_id, id)
    ON DELETE SET NULL (vendor_party_id),
  CONSTRAINT project_work_order_expense_fk
    FOREIGN KEY (org_id, expense_id)
    REFERENCES ludy_projects.project_expense (org_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT project_work_order_finance_proposal_fk
    FOREIGN KEY (org_id, finance_proposal_id)
    REFERENCES ludy_kernel.proposal (org_id, id)
    ON DELETE SET NULL (finance_proposal_id),
  CONSTRAINT project_work_order_created_by_fk
    FOREIGN KEY (org_id, created_by)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (created_by),
  CONSTRAINT project_work_order_accepted_by_fk
    FOREIGN KEY (org_id, accepted_by)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (accepted_by)
);

-- Matching leading-column btree indexes for all composite FKs (G3 conformance) and lookup paths.
CREATE INDEX IF NOT EXISTS project_work_order_project_idx
  ON ludy_projects.project_work_order (org_id, project_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS project_work_order_task_idx
  ON ludy_projects.project_work_order (org_id, project_id, task_id)
  WHERE task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_work_order_milestone_idx
  ON ludy_projects.project_work_order (org_id, project_id, milestone_id)
  WHERE milestone_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_work_order_vendor_party_idx
  ON ludy_projects.project_work_order (org_id, vendor_party_id)
  WHERE vendor_party_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS project_work_order_expense_uq
  ON ludy_projects.project_work_order (org_id, expense_id)
  WHERE expense_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_work_order_finance_proposal_idx
  ON ludy_projects.project_work_order (org_id, finance_proposal_id)
  WHERE finance_proposal_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_work_order_created_by_idx
  ON ludy_projects.project_work_order (org_id, created_by)
  WHERE created_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_work_order_accepted_by_idx
  ON ludy_projects.project_work_order (org_id, accepted_by)
  WHERE accepted_by IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS project_work_order_token_hash_uq
  ON ludy_projects.project_work_order (token_hash)
  WHERE token_hash IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_work_order');

REVOKE ALL ON TABLE ludy_projects.project_work_order FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_work_order FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_work_order FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_work_order TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_work_order;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_work_order
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_work_order;
CREATE POLICY project_visibility ON ludy_projects.project_work_order
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_work_order_user_or_system_read ON ludy_projects.project_work_order;
CREATE POLICY project_work_order_user_or_system_read ON ludy_projects.project_work_order
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_work_order_owner_insert ON ludy_projects.project_work_order;
CREATE POLICY project_work_order_owner_insert ON ludy_projects.project_work_order
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_work_order_owner_update ON ludy_projects.project_work_order;
CREATE POLICY project_work_order_owner_update ON ludy_projects.project_work_order
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id))
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_work_order_owner_delete ON ludy_projects.project_work_order;
CREATE POLICY project_work_order_owner_delete ON ludy_projects.project_work_order
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id));

-- Prevent attaching work orders to template projects or converting a work-order-bearing project into a template.
CREATE OR REPLACE FUNCTION ludy_projects.project_work_order_not_on_template() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_is_template boolean;
BEGIN
  SELECT p.is_template INTO v_is_template
    FROM ludy_projects.project p
   WHERE p.org_id = NEW.org_id
     AND p.id = NEW.project_id
     FOR SHARE;
  IF v_is_template IS TRUE THEN
    RAISE EXCEPTION 'PROJECT_TEMPLATE_FORBIDDEN' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_work_order_not_on_template()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_work_order_not_on_template() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS project_work_order_not_on_template ON ludy_projects.project_work_order;
CREATE TRIGGER project_work_order_not_on_template
  AFTER INSERT OR UPDATE OF org_id, project_id ON ludy_projects.project_work_order
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_work_order_not_on_template();

CREATE OR REPLACE FUNCTION ludy_projects.project_template_no_work_orders() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.is_template THEN
    PERFORM 1
      FROM ludy_projects.project_work_order pwo
     WHERE pwo.org_id = NEW.org_id
       AND pwo.project_id = NEW.id
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'PROJECT_TEMPLATE_FORBIDDEN' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_template_no_work_orders()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_template_no_work_orders() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS project_template_no_work_orders ON ludy_projects.project;
CREATE TRIGGER project_template_no_work_orders
  BEFORE INSERT OR UPDATE OF is_template ON ludy_projects.project
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_template_no_work_orders();

-- Auto-revoke live work-order magic links whenever a project transitions to 'archived'.
CREATE OR REPLACE FUNCTION ludy_projects.project_work_order_revoke_on_project_archive() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status = 'archived' AND OLD.status IS DISTINCT FROM 'archived' THEN
    UPDATE ludy_projects.project_work_order
       SET link_revoked_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND project_id = NEW.id
       AND token_hash IS NOT NULL
       AND link_revoked_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_work_order_revoke_on_project_archive()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_work_order_revoke_on_project_archive() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS project_work_order_revoke_on_project_archive_tr ON ludy_projects.project;
CREATE TRIGGER project_work_order_revoke_on_project_archive_tr
  AFTER UPDATE OF status ON ludy_projects.project
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_work_order_revoke_on_project_archive();

-- ---------------------------------------------------------------------------
-- 2. ludy_projects.project_work_order_submission
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_work_order_submission (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  work_order_id uuid NOT NULL,
  project_id uuid NOT NULL,
  round_no integer NOT NULL,
  claimed_amount numeric(18, 4) NOT NULL,
  delivery_note text,
  deliverable_links jsonb NOT NULL DEFAULT '[]'::jsonb,
  bank_info jsonb,
  invoice_ref text,
  submitter_name text,
  tainted boolean NOT NULL DEFAULT true,
  ip_hash text NOT NULL,
  decision text NOT NULL DEFAULT 'pending',
  decision_note text,
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_work_order_submission_round_uq UNIQUE (org_id, work_order_id, round_no),
  CONSTRAINT project_work_order_submission_scope_uq UNIQUE (org_id, project_id, work_order_id, id),
  CONSTRAINT project_work_order_submission_round_no_ck CHECK (round_no >= 1),
  CONSTRAINT project_work_order_submission_claimed_amount_ck CHECK (claimed_amount > 0),
  CONSTRAINT project_work_order_submission_delivery_note_ck CHECK (
    delivery_note IS NULL OR pg_catalog.char_length(delivery_note) <= 4000
  ),
  CONSTRAINT project_work_order_submission_deliverable_links_ck CHECK (
    pg_catalog.jsonb_typeof(deliverable_links) = 'array'
    AND pg_catalog.jsonb_array_length(deliverable_links) <= 10
  ),
  CONSTRAINT project_work_order_submission_bank_info_ck CHECK (
    bank_info IS NULL OR pg_catalog.jsonb_typeof(bank_info) = 'object'
  ),
  CONSTRAINT project_work_order_submission_invoice_ref_ck CHECK (
    invoice_ref IS NULL OR pg_catalog.char_length(pg_catalog.btrim(invoice_ref)) BETWEEN 1 AND 120
  ),
  CONSTRAINT project_work_order_submission_submitter_name_ck CHECK (
    submitter_name IS NULL OR pg_catalog.char_length(pg_catalog.btrim(submitter_name)) BETWEEN 1 AND 120
  ),
  CONSTRAINT project_work_order_submission_tainted_ck CHECK (tainted = true),
  CONSTRAINT project_work_order_submission_ip_hash_ck CHECK (ip_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT project_work_order_submission_decision_ck CHECK (
    decision IN ('pending', 'accepted', 'revision_requested')
  ),
  CONSTRAINT project_work_order_submission_decision_note_ck CHECK (
    decision_note IS NULL OR pg_catalog.char_length(decision_note) <= 2000
  ),
  CONSTRAINT project_work_order_submission_project_fk
    FOREIGN KEY (org_id, project_id)
    REFERENCES ludy_projects.project (org_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_work_order_submission_work_order_fk
    FOREIGN KEY (org_id, project_id, work_order_id)
    REFERENCES ludy_projects.project_work_order (org_id, project_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_work_order_submission_decided_by_fk
    FOREIGN KEY (org_id, decided_by)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (decided_by)
);

CREATE INDEX IF NOT EXISTS project_work_order_submission_project_wo_idx
  ON ludy_projects.project_work_order_submission (org_id, project_id, work_order_id, round_no DESC);

CREATE INDEX IF NOT EXISTS project_work_order_submission_decided_by_idx
  ON ludy_projects.project_work_order_submission (org_id, decided_by)
  WHERE decided_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_work_order_submission');

REVOKE ALL ON TABLE ludy_projects.project_work_order_submission FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_work_order_submission FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_work_order_submission FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_work_order_submission TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_work_order_submission;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_work_order_submission
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_work_order_submission;
CREATE POLICY project_visibility ON ludy_projects.project_work_order_submission
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_work_order_submission_user_or_system_read ON ludy_projects.project_work_order_submission;
CREATE POLICY project_work_order_submission_user_or_system_read ON ludy_projects.project_work_order_submission
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_work_order_submission_owner_insert ON ludy_projects.project_work_order_submission;
CREATE POLICY project_work_order_submission_owner_insert ON ludy_projects.project_work_order_submission
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_work_order_submission_owner_update ON ludy_projects.project_work_order_submission;
CREATE POLICY project_work_order_submission_owner_update ON ludy_projects.project_work_order_submission
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id))
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_work_order_submission_owner_delete ON ludy_projects.project_work_order_submission;
CREATE POLICY project_work_order_submission_owner_delete ON ludy_projects.project_work_order_submission
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id));

-- ---------------------------------------------------------------------------
-- 3. ludy_projects.project_work_order_attachment
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_work_order_attachment (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  work_order_id uuid NOT NULL,
  project_id uuid NOT NULL,
  submission_id uuid,
  filename text NOT NULL,
  content_type text NOT NULL,
  size_bytes integer NOT NULL,
  sha256 text NOT NULL,
  storage_key text NOT NULL,
  uploader_ip_hash text,
  tainted boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_work_order_attachment_storage_key_uq UNIQUE (org_id, storage_key),
  CONSTRAINT project_work_order_attachment_filename_ck CHECK (
    pg_catalog.char_length(pg_catalog.btrim(filename)) BETWEEN 1 AND 255
  ),
  CONSTRAINT project_work_order_attachment_content_type_ck CHECK (
    content_type IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'application/zip')
  ),
  CONSTRAINT project_work_order_attachment_size_bytes_ck CHECK (
    size_bytes BETWEEN 1 AND 10485760
  ),
  CONSTRAINT project_work_order_attachment_sha256_ck CHECK (
    sha256 ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT project_work_order_attachment_storage_key_ck CHECK (
    storage_key ~ ('^(?:projects/' || org_id::text || '/|orgs/' || org_id::text || '/projects/work-order-attachments/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  ),
  CONSTRAINT project_work_order_attachment_uploader_ip_hash_ck CHECK (
    uploader_ip_hash IS NULL OR uploader_ip_hash ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT project_work_order_attachment_tainted_ck CHECK (tainted = true),
  CONSTRAINT project_work_order_attachment_project_fk
    FOREIGN KEY (org_id, project_id)
    REFERENCES ludy_projects.project (org_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_work_order_attachment_work_order_fk
    FOREIGN KEY (org_id, project_id, work_order_id)
    REFERENCES ludy_projects.project_work_order (org_id, project_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_work_order_attachment_submission_fk
    FOREIGN KEY (org_id, project_id, work_order_id, submission_id)
    REFERENCES ludy_projects.project_work_order_submission (org_id, project_id, work_order_id, id)
    ON DELETE SET NULL (submission_id)
);

CREATE INDEX IF NOT EXISTS project_work_order_attachment_project_wo_idx
  ON ludy_projects.project_work_order_attachment (org_id, project_id, work_order_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS project_work_order_attachment_submission_idx
  ON ludy_projects.project_work_order_attachment (org_id, project_id, work_order_id, submission_id)
  WHERE submission_id IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_work_order_attachment');

REVOKE ALL ON TABLE ludy_projects.project_work_order_attachment FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_work_order_attachment FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_work_order_attachment FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_work_order_attachment TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_work_order_attachment;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_work_order_attachment
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_work_order_attachment;
CREATE POLICY project_visibility ON ludy_projects.project_work_order_attachment
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_work_order_attachment_user_or_system_read ON ludy_projects.project_work_order_attachment;
CREATE POLICY project_work_order_attachment_user_or_system_read ON ludy_projects.project_work_order_attachment
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_work_order_attachment_owner_insert ON ludy_projects.project_work_order_attachment;
CREATE POLICY project_work_order_attachment_owner_insert ON ludy_projects.project_work_order_attachment
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_work_order_attachment_owner_update ON ludy_projects.project_work_order_attachment;
CREATE POLICY project_work_order_attachment_owner_update ON ludy_projects.project_work_order_attachment
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id))
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_work_order_attachment_owner_delete ON ludy_projects.project_work_order_attachment;
CREATE POLICY project_work_order_attachment_owner_delete ON ludy_projects.project_work_order_attachment
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id));

-- Enqueue deleted or replaced work-order attachment blobs into task_attachment_blob_cleanup.
-- Guards on projects/<org_id>/<uuid> so synthetic RLS-matrix keys never violate cleanup CHECK.
CREATE OR REPLACE FUNCTION ludy_projects.project_work_order_attachment_enqueue_cleanup()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.storage_key IS NOT NULL AND OLD.storage_key ~ '^projects/[0-9a-f-]{36}/[0-9a-f-]{36}$' THEN
      INSERT INTO ludy_projects.task_attachment_blob_cleanup (org_id, storage_key, not_before)
      VALUES (OLD.org_id, OLD.storage_key, pg_catalog.now())
      ON CONFLICT (storage_key) DO NOTHING;
    END IF;
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.storage_key IS NOT NULL
       AND OLD.storage_key IS DISTINCT FROM NEW.storage_key
       AND OLD.storage_key ~ '^projects/[0-9a-f-]{36}/[0-9a-f-]{36}$' THEN
      INSERT INTO ludy_projects.task_attachment_blob_cleanup (org_id, storage_key, not_before)
      VALUES (OLD.org_id, OLD.storage_key, pg_catalog.now())
      ON CONFLICT (storage_key) DO NOTHING;
    END IF;
    RETURN NEW;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_work_order_attachment_enqueue_cleanup()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_work_order_attachment_enqueue_cleanup() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS project_work_order_attachment_enqueue_cleanup ON ludy_projects.project_work_order_attachment;
CREATE TRIGGER project_work_order_attachment_enqueue_cleanup
  AFTER DELETE OR UPDATE OF storage_key ON ludy_projects.project_work_order_attachment
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_work_order_attachment_enqueue_cleanup();

-- ---------------------------------------------------------------------------
-- 4. Restate ludy_projects.public_page_org(text, text) adding 'project_work_order'
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.public_page_org(p_kind text, p_key text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_token_hash text;
BEGIN
  IF p_kind = 'portal_link' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_projects.portal_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'projects')
    JOIN ludy_projects.project p
      ON p.org_id = l.org_id
     AND p.id = l.project_id
     AND p.is_template = false
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = l.org_id
     AND tm.user_id = l.created_by
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE l.token_hash = v_token_hash
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = l.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = l.created_by
        )
      );
    RETURN v_org;
  ELSIF p_kind = 'project_intake_form' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_projects.project_intake_form f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'projects')
    JOIN ludy_projects.project p
      ON p.org_id = f.org_id
     AND p.id = f.project_id
     AND p.is_template = false
     AND p.status <> 'archived'
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = f.org_id
     AND tm.user_id = f.created_by
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE f.token_hash = v_token_hash
      AND f.revoked_at IS NULL
      AND (f.expires_at IS NULL OR f.expires_at > pg_catalog.now())
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = f.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = f.created_by
        )
      );
    IF v_org IS NOT NULL THEN
      RETURN v_org;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_projects.portal_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'projects')
    JOIN ludy_projects.project p
      ON p.org_id = l.org_id
     AND p.id = l.project_id
     AND p.is_template = false
     AND p.status <> 'archived'
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = l.org_id
     AND tm.user_id = l.created_by
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE l.token_hash = v_token_hash
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND (l.allowed_emails IS NULL OR pg_catalog.cardinality(l.allowed_emails) = 0)
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = l.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = l.created_by
        )
      )
      AND EXISTS (
        SELECT 1
        FROM ludy_projects.project_intake_form f
        JOIN ludy_kernel.tenant_member ftm
          ON ftm.org_id = f.org_id
         AND ftm.user_id = f.created_by
        JOIN ludy_kernel.user_account fu
          ON fu.id = ftm.user_id
         AND fu.disabled_at IS NULL
        WHERE f.org_id = l.org_id
          AND f.project_id = l.project_id
          AND f.revoked_at IS NULL
          AND (f.expires_at IS NULL OR f.expires_at > pg_catalog.now())
          AND (
            p.visibility = 'org'
            OR ftm.role IN ('owner', 'admin')
            OR p.owner_user_id = f.created_by
            OR EXISTS (
              SELECT 1
              FROM ludy_projects.project_member pm2
              WHERE pm2.org_id = p.org_id
                AND pm2.project_id = p.id
                AND pm2.user_id = f.created_by
            )
          )
      );
    RETURN v_org;
  ELSIF p_kind = 'project_calendar_feed' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_projects.project_calendar_feed f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'projects')
    JOIN ludy_projects.project p
      ON p.org_id = f.org_id
     AND p.id = f.project_id
     AND p.is_template = false
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = f.org_id
     AND tm.user_id = f.member_id
     AND tm.role IN ('owner', 'admin', 'member', 'viewer')
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE f.token_sha256 = v_token_hash
      AND f.revoked_at IS NULL
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = f.member_id
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = f.member_id
        )
      );
    RETURN v_org;
  ELSIF p_kind = 'project_work_order' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_projects.project_work_order wo
    JOIN ludy_kernel.tenant t
      ON t.org_id = wo.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'projects')
    JOIN ludy_projects.project p
      ON p.org_id = wo.org_id
     AND p.id = wo.project_id
     AND p.is_template = false
     AND p.status <> 'archived'
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = wo.org_id
     AND tm.user_id = wo.created_by
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE wo.token_hash = v_token_hash
      AND wo.link_revoked_at IS NULL
      AND (wo.link_expires_at IS NULL OR wo.link_expires_at > pg_catalog.now())
      AND wo.status IN ('sent', 'submitted', 'revision_requested')
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = wo.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = wo.created_by
        )
      );
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown projects public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.public_page_org(text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.public_page_org(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.public_page_org(text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. SECURITY DEFINER: ludy_projects.work_order_public_view(text)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.work_order_public_view(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_wo ludy_projects.project_work_order;
  v_org_name text;
  v_project_name text;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_submissions jsonb;
  v_attachments jsonb;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT wo.* INTO v_wo
  FROM ludy_projects.project_work_order wo
  WHERE wo.token_hash = p_token_hash;

  IF v_wo.id IS NULL
     OR v_wo.link_revoked_at IS NOT NULL
     OR (v_wo.link_expires_at IS NOT NULL AND v_wo.link_expires_at <= pg_catalog.now())
     OR v_wo.status NOT IN ('sent', 'submitted', 'revision_requested') THEN
    RETURN NULL;
  END IF;

  SELECT t.name INTO v_org_name
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_wo.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.name, p.visibility, p.owner_user_id
  INTO v_project_name, v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_wo.org_id
    AND p.id = v_wo.project_id
    AND p.is_template = false
    AND p.status <> 'archived';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_wo.org_id
    AND tm.user_id = v_wo.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_wo.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_wo.org_id
         AND pm.project_id = v_wo.project_id
         AND pm.user_id = v_wo.created_by
     ) THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', s.id,
        'roundNo', s.round_no,
        'claimedAmount', s.claimed_amount::text,
        'deliveryNote', s.delivery_note,
        'deliverableLinks', s.deliverable_links,
        'hasBankInfo', (s.bank_info IS NOT NULL),
        'invoiceRef', s.invoice_ref,
        'submitterName', s.submitter_name,
        'decision', s.decision,
        'decisionNote', s.decision_note,
        'createdAt', s.created_at,
        'decidedAt', s.decided_at
      )
      ORDER BY s.round_no DESC
    ),
    '[]'::jsonb
  ) INTO v_submissions
  FROM (
    SELECT s.*
    FROM ludy_projects.project_work_order_submission s
    WHERE s.org_id = v_wo.org_id
      AND s.project_id = v_wo.project_id
      AND s.work_order_id = v_wo.id
    ORDER BY s.round_no DESC
    LIMIT 20
  ) s;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', a.id,
        'submissionId', a.submission_id,
        'filename', a.filename,
        'contentType', a.content_type,
        'sizeBytes', a.size_bytes,
        'createdAt', a.created_at
      )
      ORDER BY a.created_at ASC, a.id ASC
    ),
    '[]'::jsonb
  ) INTO v_attachments
  FROM (
    SELECT a.*
    FROM ludy_projects.project_work_order_attachment a
    WHERE a.org_id = v_wo.org_id
      AND a.project_id = v_wo.project_id
      AND a.work_order_id = v_wo.id
    ORDER BY a.created_at ASC, a.id ASC
    LIMIT 25
  ) a;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_wo.org_id,
    'orgName', v_org_name,
    'projectName', v_project_name,
    'workOrder', pg_catalog.jsonb_build_object(
      'id', v_wo.id,
      'title', v_wo.title,
      'vendorName', v_wo.vendor_name,
      'vendorKind', v_wo.vendor_kind,
      'scopeMd', v_wo.scope_md,
      'agreedAmount', v_wo.agreed_amount::text,
      'currency', v_wo.currency,
      'vatRate', v_wo.vat_rate,
      'dueOn', CASE WHEN v_wo.due_on IS NULL THEN NULL ELSE pg_catalog.to_char(v_wo.due_on, 'YYYY-MM-DD') END,
      'status', v_wo.status,
      'linkExpiresAt', v_wo.link_expires_at,
      'canSubmit', (
        v_wo.status IN ('sent', 'revision_requested')
        AND COALESCE((v_submissions->0->>'roundNo')::integer, 0) < 20
      )
    ),
    'submissions', v_submissions,
    'attachments', v_attachments
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.work_order_public_view(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.work_order_public_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.work_order_public_view(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. SECURITY DEFINER: ludy_projects.work_order_public_preflight_attachment(text)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.work_order_public_preflight_attachment(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_wo ludy_projects.project_work_order;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_pending_count integer;
  v_total_count integer;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT wo.* INTO v_wo
  FROM ludy_projects.project_work_order wo
  WHERE wo.token_hash = p_token_hash;

  IF v_wo.id IS NULL
     OR v_wo.link_revoked_at IS NOT NULL
     OR (v_wo.link_expires_at IS NOT NULL AND v_wo.link_expires_at <= pg_catalog.now())
     OR v_wo.status NOT IN ('sent', 'submitted', 'revision_requested') THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_wo.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_wo.org_id
    AND p.id = v_wo.project_id
    AND p.is_template = false
    AND p.status <> 'archived';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_wo.org_id
    AND tm.user_id = v_wo.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_wo.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_wo.org_id
         AND pm.project_id = v_wo.project_id
         AND pm.user_id = v_wo.created_by
     ) THEN
    RETURN NULL;
  END IF;

  IF v_wo.status NOT IN ('sent', 'revision_requested') THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_NOT_SUBMITTABLE',
      'httpStatus', 409,
      'message', 'Lệnh giao việc hiện đang chờ duyệt hoặc đã đóng, không thể tải thêm tệp'
    );
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE a.submission_id IS NULL),
    pg_catalog.count(*)
  INTO v_pending_count, v_total_count
  FROM ludy_projects.project_work_order_attachment a
  WHERE a.org_id = v_wo.org_id
    AND a.project_id = v_wo.project_id
    AND a.work_order_id = v_wo.id;

  IF v_pending_count >= 5 OR v_total_count >= 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_ATTACHMENT_LIMIT',
      'httpStatus', 422,
      'message', 'Đã đạt giới hạn số lượng tệp đính kèm cho lệnh giao việc này'
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_wo.org_id,
    'projectId', v_wo.project_id,
    'workOrderId', v_wo.id,
    'pendingAttachmentCount', v_pending_count,
    'maxFilesPerSubmission', 5
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.work_order_public_preflight_attachment(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.work_order_public_preflight_attachment(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.work_order_public_preflight_attachment(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 7. SECURITY DEFINER: ludy_projects.work_order_public_record_attachment(...)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.work_order_public_record_attachment(
  p_token_hash text,
  p_attachment_id uuid,
  p_filename text,
  p_content_type text,
  p_size_bytes integer,
  p_sha256 text,
  p_storage_key text,
  p_ip_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_wo ludy_projects.project_work_order;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_pending_count integer;
  v_total_count integer;
  v_filename text;
  v_now timestamptz := pg_catalog.now();
  v_expected_key text;
  v_inserted ludy_projects.project_work_order_attachment;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_attachment_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT wo.* INTO v_wo
  FROM ludy_projects.project_work_order wo
  WHERE wo.token_hash = p_token_hash
  FOR UPDATE;

  IF v_wo.id IS NULL
     OR v_wo.link_revoked_at IS NOT NULL
     OR (v_wo.link_expires_at IS NOT NULL AND v_wo.link_expires_at <= v_now)
     OR v_wo.status NOT IN ('sent', 'submitted', 'revision_requested') THEN
    RETURN NULL;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('projects.wo.attach:' || v_wo.org_id::text || ':' || v_wo.id::text, 0)
  );

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_wo.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_wo.org_id
    AND p.id = v_wo.project_id
    AND p.is_template = false
    AND p.status <> 'archived';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_wo.org_id
    AND tm.user_id = v_wo.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_wo.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_wo.org_id
         AND pm.project_id = v_wo.project_id
         AND pm.user_id = v_wo.created_by
     ) THEN
    RETURN NULL;
  END IF;

  IF v_wo.status NOT IN ('sent', 'revision_requested') THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_NOT_SUBMITTABLE',
      'httpStatus', 409,
      'message', 'Lệnh giao việc hiện đang chờ duyệt hoặc đã đóng, không thể tải thêm tệp'
    );
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE a.submission_id IS NULL),
    pg_catalog.count(*)
  INTO v_pending_count, v_total_count
  FROM ludy_projects.project_work_order_attachment a
  WHERE a.org_id = v_wo.org_id
    AND a.project_id = v_wo.project_id
    AND a.work_order_id = v_wo.id;

  IF v_pending_count >= 5 OR v_total_count >= 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_ATTACHMENT_LIMIT',
      'httpStatus', 422,
      'message', 'Đã đạt giới hạn số lượng tệp đính kèm cho lệnh giao việc này'
    );
  END IF;

  v_filename := pg_catalog.btrim(COALESCE(p_filename, ''));
  v_expected_key := 'projects/' || v_wo.org_id::text || '/' || p_attachment_id::text;

  IF pg_catalog.char_length(v_filename) < 1 OR pg_catalog.char_length(v_filename) > 255
     OR p_content_type NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'application/zip')
     OR p_size_bytes IS NULL OR p_size_bytes < 1 OR p_size_bytes > 10485760
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
     OR p_storage_key IS DISTINCT FROM v_expected_key
     OR p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Thông tin tệp đính kèm không hợp lệ'
    );
  END IF;

  INSERT INTO ludy_projects.project_work_order_attachment (
    org_id,
    id,
    work_order_id,
    project_id,
    submission_id,
    filename,
    content_type,
    size_bytes,
    sha256,
    storage_key,
    uploader_ip_hash,
    tainted,
    created_at,
    updated_at
  )
  VALUES (
    v_wo.org_id,
    p_attachment_id,
    v_wo.id,
    v_wo.project_id,
    NULL,
    v_filename,
    p_content_type,
    p_size_bytes,
    p_sha256,
    p_storage_key,
    p_ip_hash,
    true,
    v_now,
    v_now
  )
  RETURNING * INTO v_inserted;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_wo.org_id,
    'projectId', v_wo.project_id,
    'workOrderId', v_wo.id,
    'attachment', pg_catalog.jsonb_build_object(
      'id', v_inserted.id,
      'workOrderId', v_inserted.work_order_id,
      'submissionId', v_inserted.submission_id,
      'filename', v_inserted.filename,
      'contentType', v_inserted.content_type,
      'sizeBytes', v_inserted.size_bytes,
      'createdAt', v_inserted.created_at
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.work_order_public_record_attachment(text, uuid, text, text, integer, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.work_order_public_record_attachment(text, uuid, text, text, integer, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.work_order_public_record_attachment(text, uuid, text, text, integer, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 8. SECURITY DEFINER: ludy_projects.work_order_public_submit(...)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.work_order_public_submit(
  p_token_hash text,
  p_claimed_amount numeric,
  p_delivery_note text,
  p_deliverable_links jsonb,
  p_bank_info jsonb,
  p_invoice_ref text,
  p_submitter_name text,
  p_attachment_ids uuid[],
  p_ip_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_wo ludy_projects.project_work_order;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_now timestamptz := pg_catalog.now();
  v_next_round integer;
  v_links jsonb;
  v_note text;
  v_invoice_ref text;
  v_submitter_name text;
  v_dedup_att_ids uuid[];
  v_att_requested integer;
  v_att_matched integer;
  v_sub ludy_projects.project_work_order_submission;
  v_linked_ids uuid[];
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT wo.* INTO v_wo
  FROM ludy_projects.project_work_order wo
  WHERE wo.token_hash = p_token_hash
  FOR UPDATE;

  IF v_wo.id IS NULL
     OR v_wo.link_revoked_at IS NOT NULL
     OR (v_wo.link_expires_at IS NOT NULL AND v_wo.link_expires_at <= v_now)
     OR v_wo.status NOT IN ('sent', 'submitted', 'revision_requested') THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_wo.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_wo.org_id
    AND p.id = v_wo.project_id
    AND p.is_template = false
    AND p.status <> 'archived';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_wo.org_id
    AND tm.user_id = v_wo.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_wo.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_wo.org_id
         AND pm.project_id = v_wo.project_id
         AND pm.user_id = v_wo.created_by
     ) THEN
    RETURN NULL;
  END IF;

  IF v_wo.status NOT IN ('sent', 'revision_requested') THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_NOT_SUBMITTABLE',
      'httpStatus', 409,
      'message', 'Lệnh giao việc hiện đang chờ duyệt hoặc đã hoàn tất'
    );
  END IF;

  IF p_claimed_amount IS NULL
     OR p_claimed_amount <= 0
     OR p_claimed_amount > 999999999999.9999
     OR pg_catalog.round(p_claimed_amount, 4) <= 0
     OR p_claimed_amount <> pg_catalog.round(p_claimed_amount, 4) THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Số tiền đề nghị thanh toán phải lớn hơn 0 và tối đa 4 chữ số thập phân'
    );
  END IF;

  IF p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Dữ liệu yêu cầu không hợp lệ'
    );
  END IF;

  v_links := COALESCE(p_deliverable_links, '[]'::jsonb);
  IF pg_catalog.jsonb_typeof(v_links) <> 'array' OR pg_catalog.jsonb_array_length(v_links) > 10 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Danh sách liên kết bàn giao không hợp lệ'
    );
  END IF;

  IF p_bank_info IS NOT NULL AND pg_catalog.jsonb_typeof(p_bank_info) <> 'object' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Thông tin tài khoản ngân hàng không hợp lệ'
    );
  END IF;

  v_note := NULLIF(pg_catalog.btrim(COALESCE(p_delivery_note, '')), '');
  IF v_note IS NOT NULL AND pg_catalog.char_length(v_note) > 4000 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Ghi chú bàn giao vượt quá 4.000 ký tự'
    );
  END IF;

  v_invoice_ref := NULLIF(pg_catalog.btrim(COALESCE(p_invoice_ref, '')), '');
  IF v_invoice_ref IS NOT NULL AND pg_catalog.char_length(v_invoice_ref) > 120 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Số hóa đơn/chứng từ vượt quá 120 ký tự'
    );
  END IF;

  v_submitter_name := NULLIF(pg_catalog.btrim(COALESCE(p_submitter_name, '')), '');
  IF v_submitter_name IS NOT NULL AND pg_catalog.char_length(v_submitter_name) > 120 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Tên người nộp vượt quá 120 ký tự'
    );
  END IF;

  SELECT COALESCE(MAX(s.round_no), 0) + 1 INTO v_next_round
  FROM ludy_projects.project_work_order_submission s
  WHERE s.org_id = v_wo.org_id
    AND s.project_id = v_wo.project_id
    AND s.work_order_id = v_wo.id;

  IF v_next_round > 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_MAX_ROUNDS',
      'httpStatus', 422,
      'message', 'Đã đạt số vòng nộp bàn giao tối đa cho lệnh giao việc này'
    );
  END IF;

  v_dedup_att_ids := ARRAY(
    SELECT DISTINCT x
    FROM pg_catalog.unnest(COALESCE(p_attachment_ids, ARRAY[]::uuid[])) AS x
    WHERE x IS NOT NULL
  );
  v_att_requested := COALESCE(pg_catalog.cardinality(v_dedup_att_ids), 0);
  IF v_att_requested > 5 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_ATTACHMENT_LIMIT',
      'httpStatus', 422,
      'message', 'Tối đa 5 tệp đính kèm cho mỗi lần nộp bàn giao'
    );
  END IF;

  IF v_att_requested > 0 THEN
    SELECT pg_catalog.count(*) INTO v_att_matched
    FROM ludy_projects.project_work_order_attachment a
    WHERE a.org_id = v_wo.org_id
      AND a.project_id = v_wo.project_id
      AND a.work_order_id = v_wo.id
      AND a.submission_id IS NULL
      AND a.id = ANY (v_dedup_att_ids);

    IF v_att_matched <> v_att_requested THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_wo.org_id,
        'status', 'error',
        'code', 'WORK_ORDER_ATTACHMENT_INVALID',
        'httpStatus', 422,
        'message', 'Tệp đính kèm không hợp lệ hoặc đã gắn với vòng nộp trước'
      );
    END IF;
  END IF;

  INSERT INTO ludy_projects.project_work_order_submission (
    org_id,
    work_order_id,
    project_id,
    round_no,
    claimed_amount,
    delivery_note,
    deliverable_links,
    bank_info,
    invoice_ref,
    submitter_name,
    tainted,
    ip_hash,
    decision,
    created_at,
    updated_at
  )
  VALUES (
    v_wo.org_id,
    v_wo.id,
    v_wo.project_id,
    v_next_round,
    p_claimed_amount,
    v_note,
    v_links,
    p_bank_info,
    v_invoice_ref,
    v_submitter_name,
    true,
    p_ip_hash,
    'pending',
    v_now,
    v_now
  )
  RETURNING * INTO v_sub;

  IF v_att_requested > 0 THEN
    WITH linked AS (
      UPDATE ludy_projects.project_work_order_attachment a
         SET submission_id = v_sub.id,
             updated_at = v_now
       WHERE a.org_id = v_wo.org_id
         AND a.project_id = v_wo.project_id
         AND a.work_order_id = v_wo.id
         AND a.submission_id IS NULL
         AND a.id = ANY (v_dedup_att_ids)
       RETURNING a.id
    )
    SELECT COALESCE(pg_catalog.array_agg(id ORDER BY id), ARRAY[]::uuid[])
      INTO v_linked_ids
      FROM linked;
  ELSE
    v_linked_ids := ARRAY[]::uuid[];
  END IF;

  UPDATE ludy_projects.project_work_order
     SET status = 'submitted',
         updated_at = v_now
   WHERE org_id = v_wo.org_id
     AND id = v_wo.id;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_wo.org_id,
    'projectId', v_wo.project_id,
    'workOrderId', v_wo.id,
    'workOrderStatus', 'submitted',
    'submission', pg_catalog.jsonb_build_object(
      'id', v_sub.id,
      'roundNo', v_sub.round_no,
      'claimedAmount', v_sub.claimed_amount::text,
      'deliveryNote', v_sub.delivery_note,
      'deliverableLinks', v_sub.deliverable_links,
      'hasBankInfo', (v_sub.bank_info IS NOT NULL),
      'invoiceRef', v_sub.invoice_ref,
      'submitterName', v_sub.submitter_name,
      'decision', v_sub.decision,
      'createdAt', v_sub.created_at
    ),
    'linkedAttachmentIds', pg_catalog.to_jsonb(v_linked_ids)
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.work_order_public_submit(text, numeric, text, jsonb, jsonb, text, text, uuid[], text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.work_order_public_submit(text, numeric, text, jsonb, jsonb, text, text, uuid[], text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.work_order_public_submit(text, numeric, text, jsonb, jsonb, text, text, uuid[], text) TO ludy_app;

-- ============================================================================
-- 9. Restate ludy_kernel.org_purge(integer) to purge Wave 36A tables in FK-safe order
-- ============================================================================
-- migration-lint: cross-module #11031 org_purge restates the full cross-module table list from 20270603120000_ludy_hr_stage39c_sales_commission.sql to delete ludy_projects.project_work_order_attachment, ludy_projects.project_work_order_submission, and ludy_projects.project_work_order ahead of ludy_projects.project and collect work-order attachment blob keys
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
    'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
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
    'ludy_projects.project_work_order_attachment', 'ludy_projects.project_work_order_submission', 'ludy_projects.project_work_order',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_otp', 'ludy_projects.portal_csat_rating', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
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
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  -- The org's `gm` row is about to go with the other kernel rows: when it holds a gateway agent id, that id moves to the hand-off queue first, so the worker can still end the agent
  -- (#7291). The purge never calls the gateway and never waits for it; the queue entry outlives the purge with the org's kept tenant row.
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

-- migration-lint: cross-module #11031 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #11031 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11031 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11031 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
