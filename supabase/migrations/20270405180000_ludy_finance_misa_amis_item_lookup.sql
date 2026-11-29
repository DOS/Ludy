-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #4153, follow-up of S3b #4124 of #4103; plan accounting-software-sync.md step 5): browsing the items of a MISA connection's catalogue to pick its default item. Idempotent; applied files stay untouched.
--
-- The access code is sealed and only the worker opens it, so the API never reads the catalogue: a person asks (finance.misa_amis_item_lookup.request), the worker reads the item catalogue in its memory and
-- records at most 300 active entries (code up to 50 characters, name up to 128) for the person to pick from, and the result is emptied when the person closes the list, when it expires (10 minutes), or when the
-- connection is disconnected. Nothing of the catalogue is kept after that.
--
-- No new table (the Accounting PO's decision on #4153): the lookup sits on the connection row, which the org purge and the disconnect already remove whole, so there is no kernel SQL here.
--   item_lookup_state          NULL (no list), requested (waiting for the worker), ready (the list is there), failed (a fixed reason is there)
--   item_lookup_term           the text the person typed to narrow the list (up to 64 characters), or NULL
--   item_lookup_requested_by   the member who asked (the list is private to them); NULL once they left the org
--   item_lookup_requested_at   when it was asked (the worker's answer is dropped if the request was filed again since)
--   item_lookup_expires_at     when the list is emptied at the latest (10 minutes after the request)
--   item_lookup_failure        credentials, unreachable, invalid_response or catalogue_too_large: a fixed code of ours, never MISA's text
--   item_lookup_result         { items: [{ code, name }], truncated }: the only place a catalogue name is ever held, bounded in size
--
-- Who writes what: an owner or admin (the table's own update policy) files a request in their own name that ends within 30 minutes, and empties the list; the system context (the worker) moves a waiting request
-- to ready or failed and empties the list; nobody else, and no tenant role types a result. The guard below holds it, as the match check's guard does.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.misa_amis_connection
  ADD COLUMN IF NOT EXISTS item_lookup_state text,
  ADD COLUMN IF NOT EXISTS item_lookup_term text,
  ADD COLUMN IF NOT EXISTS item_lookup_requested_by uuid,
  ADD COLUMN IF NOT EXISTS item_lookup_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS item_lookup_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS item_lookup_failure text,
  ADD COLUMN IF NOT EXISTS item_lookup_result jsonb;

ALTER TABLE ludy_finance.misa_amis_connection DROP CONSTRAINT IF EXISTS misa_amis_connection_item_lookup_ck;
ALTER TABLE ludy_finance.misa_amis_connection ADD CONSTRAINT misa_amis_connection_item_lookup_ck CHECK (
  (
    item_lookup_state IS NULL AND item_lookup_term IS NULL AND item_lookup_requested_by IS NULL AND item_lookup_requested_at IS NULL
    AND item_lookup_expires_at IS NULL AND item_lookup_failure IS NULL AND item_lookup_result IS NULL
  )
  OR (
    item_lookup_state IN ('requested', 'ready', 'failed') AND item_lookup_requested_at IS NOT NULL AND item_lookup_expires_at IS NOT NULL
    AND (item_lookup_state = 'ready') = (item_lookup_result IS NOT NULL)
    AND (item_lookup_state = 'failed') = (item_lookup_failure IS NOT NULL)
  )
);
-- One CHECK per column for the sets and bounds (the shapes db's check-unions test reads, and schema.ts refines the two sets to the same unions).
ALTER TABLE ludy_finance.misa_amis_connection DROP CONSTRAINT IF EXISTS misa_amis_connection_item_lookup_values_ck;
ALTER TABLE ludy_finance.misa_amis_connection DROP CONSTRAINT IF EXISTS misa_amis_connection_item_lookup_state_ck;
ALTER TABLE ludy_finance.misa_amis_connection ADD CONSTRAINT misa_amis_connection_item_lookup_state_ck CHECK (item_lookup_state IS NULL OR item_lookup_state IN ('requested', 'ready', 'failed'));
ALTER TABLE ludy_finance.misa_amis_connection DROP CONSTRAINT IF EXISTS misa_amis_connection_item_lookup_failure_ck;
ALTER TABLE ludy_finance.misa_amis_connection ADD CONSTRAINT misa_amis_connection_item_lookup_failure_ck CHECK (item_lookup_failure IS NULL OR item_lookup_failure IN ('credentials', 'unreachable', 'invalid_response', 'catalogue_too_large'));
ALTER TABLE ludy_finance.misa_amis_connection DROP CONSTRAINT IF EXISTS misa_amis_connection_item_lookup_term_ck;
ALTER TABLE ludy_finance.misa_amis_connection ADD CONSTRAINT misa_amis_connection_item_lookup_term_ck CHECK (item_lookup_term IS NULL OR pg_catalog.char_length(item_lookup_term) BETWEEN 1 AND 64);
-- 192 KB: the cap counts the uncompressed jsonb bytes, and 300 entries of at most 50 + 128 characters of Vietnamese text (up to 3 bytes a character, plus the keys) come to under 170 KB; nothing bigger is ever held.
ALTER TABLE ludy_finance.misa_amis_connection DROP CONSTRAINT IF EXISTS misa_amis_connection_item_lookup_result_ck;
ALTER TABLE ludy_finance.misa_amis_connection ADD CONSTRAINT misa_amis_connection_item_lookup_result_ck CHECK (item_lookup_result IS NULL OR (pg_catalog.jsonb_typeof(item_lookup_result) = 'object' AND pg_catalog.pg_column_size(item_lookup_result) <= 196608));
-- The member who asked: when they leave the org the list stays private to nobody but is emptied with the next expiry (the column goes NULL, the row keeps its state).
ALTER TABLE ludy_finance.misa_amis_connection DROP CONSTRAINT IF EXISTS misa_amis_connection_item_lookup_member_fk;
ALTER TABLE ludy_finance.misa_amis_connection ADD CONSTRAINT misa_amis_connection_item_lookup_member_fk
  FOREIGN KEY (org_id, item_lookup_requested_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (item_lookup_requested_by);
CREATE INDEX IF NOT EXISTS misa_amis_connection_item_lookup_by_idx ON ludy_finance.misa_amis_connection (org_id, item_lookup_requested_by) WHERE item_lookup_requested_by IS NOT NULL;

-- The columns a tenant role may update (an owner or admin asks and empties through the commands, the worker records through its command); the table's own update policy already allows only owners, admins and the system.
GRANT UPDATE (item_lookup_state, item_lookup_term, item_lookup_requested_by, item_lookup_requested_at, item_lookup_expires_at, item_lookup_failure, item_lookup_result) ON ludy_finance.misa_amis_connection TO ludy_tenant;

-- The guard: a tenant role (a person's command or the worker's) moves the lookup columns only along the states above, and inserts a row with none of them filled. An update that changes none of them (the matrix's probe)
-- passes; so does a superuser (a restore) and the table's owner (the foreign key's own SET NULL).
CREATE OR REPLACE FUNCTION ludy_finance.misa_amis_item_lookup_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_tenant boolean := pg_catalog.pg_has_role(current_user, 'ludy_tenant', 'MEMBER')
    AND NOT (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user);
  v_system boolean := (SELECT ludy_kernel.ctx_actor_type()) = 'system';
BEGIN
  IF NOT v_tenant THEN
    RETURN NEW;
  END IF;
  -- A new connection row starts with no list: a tenant role may not insert one with any lookup column filled (an owner or admin asks only by updating the row, through the command).
  IF TG_OP = 'INSERT' THEN
    IF NEW.item_lookup_state IS NULL AND NEW.item_lookup_term IS NULL AND NEW.item_lookup_requested_by IS NULL AND NEW.item_lookup_requested_at IS NULL
       AND NEW.item_lookup_expires_at IS NULL AND NEW.item_lookup_failure IS NULL AND NEW.item_lookup_result IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'MISA_AMIS_ITEM_LOOKUP_STATE' USING ERRCODE = '42501';
  END IF;
  IF (NEW.item_lookup_state, NEW.item_lookup_term, NEW.item_lookup_requested_by, NEW.item_lookup_requested_at, NEW.item_lookup_expires_at, NEW.item_lookup_failure, NEW.item_lookup_result)
     IS NOT DISTINCT FROM
     (OLD.item_lookup_state, OLD.item_lookup_term, OLD.item_lookup_requested_by, OLD.item_lookup_requested_at, OLD.item_lookup_expires_at, OLD.item_lookup_failure, OLD.item_lookup_result) THEN
    RETURN NEW;
  END IF;
  -- The foreign key's own SET NULL when the member who asked leaves the org (it also runs under a tenant-member login on a shared database): only the asker goes, the rest stays until it expires.
  IF NEW.item_lookup_requested_by IS NULL AND OLD.item_lookup_requested_by IS NOT NULL
     AND (NEW.item_lookup_state, NEW.item_lookup_term, NEW.item_lookup_requested_at, NEW.item_lookup_expires_at, NEW.item_lookup_failure, NEW.item_lookup_result)
         IS NOT DISTINCT FROM (OLD.item_lookup_state, OLD.item_lookup_term, OLD.item_lookup_requested_at, OLD.item_lookup_expires_at, OLD.item_lookup_failure, OLD.item_lookup_result) THEN
    RETURN NEW;
  END IF;
  -- Emptying the list (the person closes it, or it expired) is for an owner, an admin and the worker alike.
  IF NEW.item_lookup_state IS NULL AND NEW.item_lookup_term IS NULL AND NEW.item_lookup_requested_by IS NULL AND NEW.item_lookup_requested_at IS NULL
     AND NEW.item_lookup_expires_at IS NULL AND NEW.item_lookup_failure IS NULL AND NEW.item_lookup_result IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_system THEN
    -- The worker answers a waiting request: ready or failed, with the request itself untouched.
    IF OLD.item_lookup_state = 'requested' AND NEW.item_lookup_state IN ('ready', 'failed')
       AND (NEW.item_lookup_term, NEW.item_lookup_requested_by, NEW.item_lookup_requested_at, NEW.item_lookup_expires_at)
           IS NOT DISTINCT FROM (OLD.item_lookup_term, OLD.item_lookup_requested_by, OLD.item_lookup_requested_at, OLD.item_lookup_expires_at) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'MISA_AMIS_ITEM_LOOKUP_STATE' USING ERRCODE = '42501';
  END IF;
  -- A person asks: a new waiting request in their own name with no result, which ends within 30 minutes (so a list is never kept for long).
  IF NEW.item_lookup_state = 'requested' AND NEW.item_lookup_failure IS NULL AND NEW.item_lookup_result IS NULL
     AND NEW.item_lookup_requested_by IS NOT DISTINCT FROM (SELECT ludy_kernel.ctx_user_id())
     AND NEW.item_lookup_requested_at IS NOT NULL AND NEW.item_lookup_expires_at IS NOT NULL
     AND NEW.item_lookup_expires_at <= pg_catalog.now() + pg_catalog.make_interval(mins => 30) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'MISA_AMIS_ITEM_LOOKUP_STATE' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ludy_finance.misa_amis_item_lookup_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS misa_amis_item_lookup_guard ON ludy_finance.misa_amis_connection;
CREATE TRIGGER misa_amis_item_lookup_guard BEFORE INSERT OR UPDATE OF item_lookup_state, item_lookup_term, item_lookup_requested_by, item_lookup_requested_at, item_lookup_expires_at, item_lookup_failure, item_lookup_result
  ON ludy_finance.misa_amis_connection FOR EACH ROW EXECUTE FUNCTION ludy_finance.misa_amis_item_lookup_guard();
ALTER TABLE ludy_finance.misa_amis_connection ENABLE ALWAYS TRIGGER misa_amis_item_lookup_guard;

-- The worker's queues: the lookup (one read of the item catalogue per press; the command returns the waiting request for the same member and term within a minute and refuses any other press by that member on that connection within a minute, and the job answers only the request it was queued for) and its delayed
-- expiry (one per request, which empties the list if it is still there). Ids only in either job. Dead-lettered like the others.
SELECT ludy_jobs.create_queue('finance-misa-amis-item-lookup', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
SELECT ludy_jobs.create_queue('finance-misa-amis-item-lookup-expire', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
