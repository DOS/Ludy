-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Email E7 (issue #544, plan docs/plan/email.md sections 3.3, 3.6, 3.7, 3.11, 3.12, ADR-0034):
-- Audiences (lists and segments), audience_member (NO_UPDATE), campaigns with draft-only insert and
-- approval/revision/content_hash transition guards, append-only R2 campaign_approval (AUTHOR_ONLY),
-- system-only campaign_recipient snapshots, and org-level marketing_setting (lazy UNIQUE (org_id)).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.audience (lists and saved-filter segments)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.audience (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  kind text NOT NULL CHECK (kind IN ('list', 'segment')),
  name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR pg_catalog.length(description) <= 500),
  filter jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(filter) = 'object' AND pg_catalog.pg_column_size(filter) <= 16384),
  archived_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT audience_kind_filter_ck CHECK ((kind = 'list' AND filter = '{}'::jsonb) OR kind = 'segment')
);

CREATE UNIQUE INDEX IF NOT EXISTS audience_org_active_name_uq
  ON ludy_email.audience (org_id, pg_catalog.lower(pg_catalog.btrim(name)))
  WHERE archived_at IS NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_email.audience');
REVOKE UPDATE ON ludy_email.audience FROM ludy_tenant;
GRANT UPDATE (name, description, filter, archived_at, updated_at)
  ON ludy_email.audience TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_email.audience_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'AUDIENCE_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.audience_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_audience_guard ON ludy_email.audience;
CREATE TRIGGER b_audience_guard BEFORE UPDATE ON ludy_email.audience
  FOR EACH ROW EXECUTE FUNCTION ludy_email.audience_guard();
ALTER TABLE ludy_email.audience ENABLE ALWAYS TRIGGER b_audience_guard;

-- ---------------------------------------------------------------------------
-- 2. ludy_email.audience_member (NO_UPDATE: insert and delete only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.audience_member (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  audience_id uuid NOT NULL,
  contact_point_id uuid NOT NULL,
  added_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT audience_member_uq UNIQUE (org_id, audience_id, contact_point_id),
  CONSTRAINT audience_member_audience_fk FOREIGN KEY (org_id, audience_id)
    REFERENCES ludy_email.audience (org_id, id) ON DELETE CASCADE,
  CONSTRAINT audience_member_contact_point_fk FOREIGN KEY (org_id, contact_point_id)
    REFERENCES ludy_kernel.contact_point (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS audience_member_cp_idx
  ON ludy_email.audience_member (org_id, contact_point_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.audience_member');
REVOKE UPDATE ON ludy_email.audience_member FROM ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_email.audience_member_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_kind text;
  v_cp_kind text;
  v_erased timestamptz;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  SELECT a.kind INTO v_kind
    FROM ludy_email.audience a
   WHERE a.org_id = NEW.org_id AND a.id = NEW.audience_id;
  IF NOT FOUND OR v_kind <> 'list' THEN
    RAISE EXCEPTION 'AUDIENCE_LIST_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT cp.kind, cp.erased_at INTO v_cp_kind, v_erased
    FROM ludy_kernel.contact_point cp
   WHERE cp.org_id = NEW.org_id AND cp.id = NEW.contact_point_id;
  IF NOT FOUND OR v_cp_kind <> 'email' OR v_erased IS NOT NULL THEN
    RAISE EXCEPTION 'AUDIENCE_EMAIL_CONTACT_REQUIRED' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.audience_member_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_audience_member_guard ON ludy_email.audience_member;
CREATE TRIGGER b_audience_member_guard BEFORE INSERT ON ludy_email.audience_member
  FOR EACH ROW EXECUTE FUNCTION ludy_email.audience_member_guard();
ALTER TABLE ludy_email.audience_member ENABLE ALWAYS TRIGGER b_audience_member_guard;

-- ---------------------------------------------------------------------------
-- 3. ludy_email.campaign & ludy_email.campaign_approval (APPEND_ONLY, AUTHOR_ONLY)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.campaign (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  topic_id uuid NOT NULL,
  audience_id uuid NOT NULL,
  locale text NOT NULL DEFAULT 'vi' CHECK (locale IN ('vi', 'en')),
  from_local_part text NOT NULL DEFAULT 'no-reply'
    CHECK (from_local_part ~ '^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$' AND from_local_part NOT LIKE '%..%'),
  reply_to text CHECK (reply_to IS NULL OR (pg_catalog.length(reply_to) BETWEEN 3 AND 254 AND reply_to LIKE '_%@_%')),
  subject text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(subject)) BETWEEN 1 AND 240),
  preheader text NOT NULL DEFAULT '' CHECK (pg_catalog.length(preheader) <= 240),
  blocks jsonb NOT NULL CHECK (
    pg_catalog.jsonb_typeof(blocks) = 'array'
    AND pg_catalog.jsonb_array_length(blocks) BETWEEN 1 AND 100
    AND pg_catalog.pg_column_size(blocks) <= 262144
  ),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'in_review', 'approved', 'scheduled', 'sending', 'sent', 'paused', 'cancelled')),
  ai_drafted boolean NOT NULL DEFAULT false,
  scheduled_at timestamptz,
  started_at timestamptz,
  sent_at timestamptz,
  paused_at timestamptz,
  pause_reason text CHECK (pause_reason IS NULL OR pause_reason IN ('manual', 'guard', 'domain_failing', 'daily_cap')),
  cancelled_at timestamptz,
  recipient_snapshot_done boolean NOT NULL DEFAULT false,
  total_recipients integer NOT NULL DEFAULT 0 CHECK (total_recipients >= 0),
  queued_count integer NOT NULL DEFAULT 0 CHECK (queued_count >= 0),
  skipped_count integer NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  created_by uuid NOT NULL,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT campaign_topic_fk FOREIGN KEY (org_id, topic_id) REFERENCES ludy_email.topic (org_id, id),
  CONSTRAINT campaign_audience_fk FOREIGN KEY (org_id, audience_id) REFERENCES ludy_email.audience (org_id, id)
);

CREATE INDEX IF NOT EXISTS campaign_org_status_idx
  ON ludy_email.campaign (org_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS campaign_topic_idx
  ON ludy_email.campaign (org_id, topic_id);
CREATE INDEX IF NOT EXISTS campaign_audience_idx
  ON ludy_email.campaign (org_id, audience_id);
CREATE INDEX IF NOT EXISTS campaign_due_idx
  ON ludy_email.campaign (scheduled_at)
  WHERE status IN ('scheduled', 'sending');

SELECT ludy_kernel.apply_tenant_rls('ludy_email.campaign');
REVOKE UPDATE ON ludy_email.campaign FROM ludy_tenant;
GRANT UPDATE (
  name, topic_id, audience_id, locale, from_local_part, reply_to, subject, preheader, blocks,
  revision, content_hash, status, ai_drafted, scheduled_at, started_at, sent_at,
  paused_at, pause_reason, cancelled_at, recipient_snapshot_done, total_recipients,
  queued_count, skipped_count, updated_by, updated_at
) ON ludy_email.campaign TO ludy_tenant;

CREATE TABLE IF NOT EXISTS ludy_email.campaign_approval (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  campaign_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  decided_by uuid NOT NULL,
  reason text CHECK (reason IS NULL OR pg_catalog.length(reason) <= 500),
  snapshot jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(snapshot) = 'object' AND pg_catalog.pg_column_size(snapshot) <= 327680),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT campaign_approval_campaign_fk FOREIGN KEY (org_id, campaign_id)
    REFERENCES ludy_email.campaign (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS campaign_approval_campaign_idx
  ON ludy_email.campaign_approval (org_id, campaign_id, revision DESC, created_at DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.campaign_approval', true);
REVOKE UPDATE, DELETE ON ludy_email.campaign_approval FROM ludy_tenant;

-- Human-only R2 campaign review decisions (AUTHOR_ONLY, MEMBER_VY_READS = false): user context only.
DROP POLICY IF EXISTS campaign_approval_user_select ON ludy_email.campaign_approval;
CREATE POLICY campaign_approval_user_select ON ludy_email.campaign_approval
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = campaign_approval.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  );

DROP POLICY IF EXISTS campaign_approval_admin_insert ON ludy_email.campaign_approval;
CREATE POLICY campaign_approval_admin_insert ON ludy_email.campaign_approval
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND decided_by = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = campaign_approval.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
  );

-- Non-ENABLE ALWAYS so replicaDeleteRows cleans up test fixtures while org_purge sets ludy.org_purge.
CREATE OR REPLACE FUNCTION ludy_email.campaign_approval_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'APPEND_ONLY: table ludy_email.campaign_approval is append-only' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ludy_email.campaign_approval_append_only() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS append_only_row ON ludy_email.campaign_approval;
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON ludy_email.campaign_approval
  FOR EACH ROW EXECUTE FUNCTION ludy_email.campaign_approval_append_only();

CREATE OR REPLACE FUNCTION ludy_email.campaign_approval_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_campaign record;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL OR NEW.decided_by IS DISTINCT FROM v_user THEN
    RAISE EXCEPTION 'CAMPAIGN_APPROVAL_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'CAMPAIGN_APPROVAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT c.status, c.revision, c.content_hash
    INTO v_campaign
    FROM ludy_email.campaign c
   WHERE c.org_id = NEW.org_id AND c.id = NEW.campaign_id;

  IF NOT FOUND
     OR v_campaign.status <> 'in_review'
     OR v_campaign.revision IS DISTINCT FROM NEW.revision
     OR v_campaign.content_hash IS DISTINCT FROM NEW.content_hash THEN
    RAISE EXCEPTION 'CAMPAIGN_APPROVAL_MISMATCH' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.campaign_approval_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_campaign_approval_guard ON ludy_email.campaign_approval;
CREATE TRIGGER b_campaign_approval_guard BEFORE INSERT ON ludy_email.campaign_approval
  FOR EACH ROW EXECUTE FUNCTION ludy_email.campaign_approval_guard();
ALTER TABLE ludy_email.campaign_approval ENABLE ALWAYS TRIGGER b_campaign_approval_guard;

CREATE OR REPLACE FUNCTION ludy_email.campaign_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_actor text := ludy_kernel.ctx_actor_type();
  v_content_changed boolean;
  v_approved boolean;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft'
       OR NEW.revision <> 1
       OR NEW.scheduled_at IS NOT NULL
       OR NEW.started_at IS NOT NULL
       OR NEW.sent_at IS NOT NULL
       OR NEW.paused_at IS NOT NULL
       OR NEW.pause_reason IS NOT NULL
       OR NEW.cancelled_at IS NOT NULL
       OR NEW.recipient_snapshot_done
       OR NEW.total_recipients <> 0
       OR NEW.queued_count <> 0
       OR NEW.skipped_count <> 0 THEN
      RAISE EXCEPTION 'CAMPAIGN_DRAFT_ONLY' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'CAMPAIGN_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op timestamp touches (updated_at = updated_at).
  IF (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at', 'updated_by'])
     IS NOT DISTINCT FROM
     (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at', 'updated_by']) THEN
    RETURN NEW;
  END IF;

  v_content_changed := ROW(
    NEW.name, NEW.topic_id, NEW.audience_id, NEW.locale, NEW.from_local_part,
    NEW.reply_to, NEW.subject, NEW.preheader, NEW.blocks, NEW.content_hash, NEW.ai_drafted
  ) IS DISTINCT FROM ROW(
    OLD.name, OLD.topic_id, OLD.audience_id, OLD.locale, OLD.from_local_part,
    OLD.reply_to, OLD.subject, OLD.preheader, OLD.blocks, OLD.content_hash, OLD.ai_drafted
  );

  IF v_content_changed OR NEW.revision IS DISTINCT FROM OLD.revision THEN
    IF NEW.status <> 'draft' OR OLD.status IN ('sending', 'sent', 'paused', 'cancelled') THEN
      RAISE EXCEPTION 'CAMPAIGN_CONTENT_FROZEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.revision < OLD.revision THEN
      RAISE EXCEPTION 'CAMPAIGN_REVISION_REGRESSION' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_approved := EXISTS (
      SELECT 1
        FROM ludy_email.campaign_approval ca
       WHERE ca.org_id = OLD.org_id
         AND ca.campaign_id = OLD.id
         AND ca.revision = OLD.revision
         AND ca.content_hash = OLD.content_hash
         AND ca.decision = 'approved'
    );

    IF OLD.status = 'draft' AND NEW.status IN ('in_review', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'in_review' AND NEW.status IN ('draft', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'in_review' AND NEW.status = 'approved' THEN
      IF NOT v_approved THEN
        RAISE EXCEPTION 'CAMPAIGN_APPROVAL_REQUIRED' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'approved' AND NEW.status IN ('draft', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'approved' AND NEW.status = 'scheduled' THEN
      IF NOT v_approved OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
        RAISE EXCEPTION 'CAMPAIGN_SCHEDULE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'scheduled' AND NEW.status IN ('draft', 'paused', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'scheduled' AND NEW.status = 'sending' THEN
      IF NOT v_approved OR v_actor IS DISTINCT FROM 'system' THEN
        RAISE EXCEPTION 'CAMPAIGN_SEND_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'sending' AND NEW.status IN ('paused', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'sending' AND NEW.status = 'sent' THEN
      IF v_actor IS DISTINCT FROM 'system' THEN
        RAISE EXCEPTION 'CAMPAIGN_SENT_SYSTEM_ONLY' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'paused' AND NEW.status = 'cancelled' THEN
      RETURN NEW;
    ELSIF OLD.status = 'paused' AND NEW.status = 'sending' THEN
      IF NOT v_approved OR (v_actor IS DISTINCT FROM 'system' AND (v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL)) THEN
        RAISE EXCEPTION 'CAMPAIGN_RESUME_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSE
      RAISE EXCEPTION 'CAMPAIGN_INVALID_TRANSITION' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF (ROW(NEW.scheduled_at, NEW.started_at, NEW.sent_at, NEW.recipient_snapshot_done, NEW.total_recipients, NEW.queued_count, NEW.skipped_count)
      IS DISTINCT FROM
      ROW(OLD.scheduled_at, OLD.started_at, OLD.sent_at, OLD.recipient_snapshot_done, OLD.total_recipients, OLD.queued_count, OLD.skipped_count))
     AND v_actor IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'CAMPAIGN_PROGRESS_SYSTEM_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.campaign_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_campaign_guard ON ludy_email.campaign;
CREATE TRIGGER b_campaign_guard BEFORE INSERT OR UPDATE ON ludy_email.campaign
  FOR EACH ROW EXECUTE FUNCTION ludy_email.campaign_guard();
ALTER TABLE ludy_email.campaign ENABLE ALWAYS TRIGGER b_campaign_guard;

-- ---------------------------------------------------------------------------
-- 4. ludy_email.campaign_recipient (system-only snapshot & delivery tracking)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.campaign_recipient (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  campaign_id uuid NOT NULL,
  contact_point_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'queued', 'skipped', 'sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'ambiguous')),
  mail_message_id uuid,
  skip_reason text CHECK (skip_reason IS NULL OR skip_reason IN ('suppressed', 'unsubscribed', 'freq_cap_24h', 'erased', 'daily_cap', 'cancelled')),
  queued_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT campaign_recipient_uq UNIQUE (org_id, campaign_id, contact_point_id),
  CONSTRAINT campaign_recipient_campaign_fk FOREIGN KEY (org_id, campaign_id)
    REFERENCES ludy_email.campaign (org_id, id) ON DELETE CASCADE,
  CONSTRAINT campaign_recipient_contact_point_fk FOREIGN KEY (org_id, contact_point_id)
    REFERENCES ludy_kernel.contact_point (org_id, id) ON DELETE CASCADE,
  CONSTRAINT campaign_recipient_mail_fk FOREIGN KEY (org_id, mail_message_id)
    REFERENCES ludy_kernel.mail_message (org_id, id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS campaign_recipient_pending_idx
  ON ludy_email.campaign_recipient (org_id, campaign_id, status, id);
CREATE INDEX IF NOT EXISTS campaign_recipient_mail_idx
  ON ludy_email.campaign_recipient (org_id, mail_message_id)
  WHERE mail_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS campaign_recipient_cp_idx
  ON ludy_email.campaign_recipient (org_id, contact_point_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.campaign_recipient');
REVOKE UPDATE, DELETE ON ludy_email.campaign_recipient FROM ludy_tenant;
GRANT UPDATE (status, mail_message_id, skip_reason, queued_at, sent_at, updated_at)
  ON ludy_email.campaign_recipient TO ludy_tenant;

DROP POLICY IF EXISTS campaign_recipient_system_insert ON ludy_email.campaign_recipient;
CREATE POLICY campaign_recipient_system_insert ON ludy_email.campaign_recipient
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system');

CREATE OR REPLACE FUNCTION ludy_email.campaign_recipient_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_actor text := ludy_kernel.ctx_actor_type();
  v_campaign record;
  v_subscribed boolean;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'CAMPAIGN_RECIPIENT_SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT c.id, c.topic_id, c.status, c.revision, c.content_hash
      INTO v_campaign
      FROM ludy_email.campaign c
     WHERE c.org_id = NEW.org_id AND c.id = NEW.campaign_id;

    IF NOT FOUND
       OR v_campaign.status <> 'sending'
       OR NOT EXISTS (
         SELECT 1
           FROM ludy_email.campaign_approval ca
          WHERE ca.org_id = NEW.org_id
            AND ca.campaign_id = NEW.campaign_id
            AND ca.revision = v_campaign.revision
            AND ca.content_hash = v_campaign.content_hash
            AND ca.decision = 'approved'
       ) THEN
      RAISE EXCEPTION 'CAMPAIGN_NOT_APPROVED_SENDING' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.contact_point cp
        JOIN ludy_email.subscription s
          ON s.org_id = cp.org_id
         AND s.contact_point_id = cp.id
         AND s.topic_id = v_campaign.topic_id
       WHERE cp.org_id = NEW.org_id
         AND cp.id = NEW.contact_point_id
         AND cp.kind = 'email'
         AND cp.erased_at IS NULL
         AND cp.value_norm IS NOT NULL
         AND s.status = 'subscribed'
    ) INTO v_subscribed;

    IF NOT v_subscribed THEN
      RAISE EXCEPTION 'CAMPAIGN_RECIPIENT_UNSUBSCRIBED' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.contact_point_id IS DISTINCT FROM OLD.contact_point_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'CAMPAIGN_RECIPIENT_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF (pg_catalog.to_jsonb(NEW) - 'updated_at') IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'updated_at') THEN
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'CAMPAIGN_RECIPIENT_SYSTEM_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.campaign_recipient_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_campaign_recipient_guard ON ludy_email.campaign_recipient;
CREATE TRIGGER b_campaign_recipient_guard BEFORE INSERT OR UPDATE ON ludy_email.campaign_recipient
  FOR EACH ROW EXECUTE FUNCTION ludy_email.campaign_recipient_guard();
ALTER TABLE ludy_email.campaign_recipient ENABLE ALWAYS TRIGGER b_campaign_recipient_guard;

-- ---------------------------------------------------------------------------
-- 5. ludy_email.marketing_setting (lazy org settings & 7-day rolling guard)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.marketing_setting (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  qc_label_enabled boolean NOT NULL DEFAULT true,
  four_eyes_above integer NOT NULL DEFAULT 500 CHECK (four_eyes_above BETWEEN 0 AND 1000000),
  four_eyes_enabled boolean NOT NULL DEFAULT true,
  warmup_daily_cap integer NOT NULL DEFAULT 50 CHECK (warmup_daily_cap BETWEEN 1 AND 1000000),
  warmup_last_scaled_on date,
  max_daily_cap integer NOT NULL DEFAULT 1000 CHECK (max_daily_cap BETWEEN 1 AND 1000000),
  guard_paused_at timestamptz,
  guard_pause_reason text CHECK (guard_pause_reason IS NULL OR guard_pause_reason IN ('complaint_rate', 'hard_bounce_rate', 'both')),
  guard_complaint_rate numeric(6, 5),
  guard_bounce_rate numeric(6, 5),
  guard_resumed_at timestamptz,
  guard_resumed_by uuid,
  guard_resume_reason text CHECK (guard_resume_reason IS NULL OR pg_catalog.length(pg_catalog.btrim(guard_resume_reason)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT marketing_setting_org_uq UNIQUE (org_id)
);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.marketing_setting');
REVOKE UPDATE, DELETE ON ludy_email.marketing_setting FROM ludy_tenant;
GRANT UPDATE (
  qc_label_enabled, four_eyes_above, four_eyes_enabled, warmup_daily_cap, warmup_last_scaled_on,
  guard_paused_at, guard_pause_reason, guard_complaint_rate, guard_bounce_rate,
  guard_resumed_at, guard_resumed_by, guard_resume_reason, updated_at
) ON ludy_email.marketing_setting TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_email.marketing_setting_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_manager boolean := false;
  v_is_owner boolean := false;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF v_actor = 'user' AND ludy_kernel.ctx_agent_id() IS NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
    ),
    EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role = 'owner'
    )
    INTO v_is_manager, v_is_owner;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_actor IS DISTINCT FROM 'system' AND NOT v_is_manager THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.guard_paused_at IS NOT NULL OR NEW.guard_pause_reason IS NOT NULL
       OR NEW.guard_resumed_at IS NOT NULL OR NEW.guard_resumed_by IS NOT NULL
       OR NEW.guard_resume_reason IS NOT NULL THEN
      RAISE EXCEPTION 'MARKETING_SETTING_GUARD_STATE' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.max_daily_cap IS DISTINCT FROM OLD.max_daily_cap
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'MARKETING_SETTING_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF (pg_catalog.to_jsonb(NEW) - 'updated_at') IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'updated_at') THEN
    RETURN NEW;
  END IF;

  IF OLD.guard_paused_at IS NOT NULL AND NEW.guard_paused_at IS NULL THEN
    IF NOT v_is_owner OR NEW.guard_resumed_by IS DISTINCT FROM v_user
       OR NEW.guard_resumed_at IS NULL OR NEW.guard_resume_reason IS NULL THEN
      RAISE EXCEPTION 'MARKETING_GUARD_RESUME_OWNER_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF (NEW.guard_paused_at IS NOT NULL AND NEW.guard_paused_at IS DISTINCT FROM OLD.guard_paused_at)
     OR NEW.warmup_daily_cap IS DISTINCT FROM OLD.warmup_daily_cap
     OR NEW.warmup_last_scaled_on IS DISTINCT FROM OLD.warmup_last_scaled_on THEN
    IF v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'MARKETING_SETTING_SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF ROW(NEW.qc_label_enabled, NEW.four_eyes_above, NEW.four_eyes_enabled)
     IS DISTINCT FROM
     ROW(OLD.qc_label_enabled, OLD.four_eyes_above, OLD.four_eyes_enabled) THEN
    IF NOT v_is_manager THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.marketing_setting_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_marketing_setting_guard ON ludy_email.marketing_setting;
CREATE TRIGGER b_marketing_setting_guard BEFORE INSERT OR UPDATE ON ludy_email.marketing_setting
  FOR EACH ROW EXECUTE FUNCTION ludy_email.marketing_setting_guard();
ALTER TABLE ludy_email.marketing_setting ENABLE ALWAYS TRIGGER b_marketing_setting_guard;

-- ---------------------------------------------------------------------------
-- 6. Worker campaign sweep helper (ludy_worker only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.campaigns_due_claim(p_limit integer DEFAULT 20)
RETURNS TABLE (org_id uuid, campaign_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.org_id, c.id
    FROM ludy_email.campaign c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
   WHERE ludy_kernel.org_app_on(c.org_id, 'email')
     AND (
       (c.status = 'scheduled' AND c.scheduled_at <= pg_catalog.now())
       OR c.status = 'sending'
       OR (
         c.status = 'paused'
         AND c.pause_reason = 'daily_cap'
         AND c.paused_at IS NOT NULL
         AND (c.paused_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
       )
     )
   ORDER BY
     CASE
       WHEN c.status = 'scheduled'
            OR c.status = 'paused'
            OR NOT c.recipient_snapshot_done
            OR EXISTS (
              SELECT 1 FROM ludy_email.campaign_recipient r
               WHERE r.org_id = c.org_id AND r.campaign_id = c.id AND r.status = 'pending'
            ) THEN 0
       ELSE 1
     END ASC,
     COALESCE(c.scheduled_at, c.started_at, c.created_at) ASC,
     c.id ASC
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)
$$;
REVOKE ALL ON FUNCTION ludy_email.campaigns_due_claim(integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.campaigns_due_claim(integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_email.campaign_has_independent_approver(p_campaign_id uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_org IS NULL OR v_actor IS DISTINCT FROM 'system' OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF p_campaign_id IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM ludy_email.campaign c
      JOIN ludy_email.campaign_approval ca
        ON ca.org_id = c.org_id
       AND ca.campaign_id = c.id
       AND ca.revision = c.revision
       AND ca.content_hash = c.content_hash
       AND ca.decision = 'approved'
     WHERE c.org_id = v_org
       AND c.id = p_campaign_id
       AND ca.decided_by IS DISTINCT FROM c.created_by
       AND ca.decided_by IS DISTINCT FROM c.updated_by
  );
END $$;
REVOKE ALL ON FUNCTION ludy_email.campaign_has_independent_approver(uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.campaign_has_independent_approver(uuid) TO ludy_worker;
