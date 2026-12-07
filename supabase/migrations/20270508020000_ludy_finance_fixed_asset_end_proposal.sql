-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6715, slice 2b): the disposal voucher proposal of a fixed asset's end, kept beside the asset instead of on it.
--
-- finance.fixed_asset.end proposes the voucher that takes a disposed or written-off asset off the books, but the proposal was only in the audit row, and an ended asset cannot be ended again (its row is
-- frozen once ended_month is set, and that stays), so a rejected proposal, or an asset ended as something else, could never get its voucher. This table records the link, append-only:
--
-- ludy_finance.fixed_asset_end_proposal   one row per end made after this migration, and one per later proposal of the same end: the asset, the proposal (NULL when the end asked for no voucher, an asset
--                                         ended as something else) and who. The latest row of an asset (created_at, then id) is the live link. An asset is "tracked" when it has a row; an asset ended before this
--                                         migration has none (no backfill), so Ludy cannot tell whether a voucher was asked for it and keeps refusing a second end. UNIQUE (org_id, proposal_id) lets a proposal be
--                                         named once and NULL any number of times. proposal_id is a soft link, no foreign key: proposals live in ludy_kernel. A row is accepted only for an ended asset (guard
--                                         trigger). Tenant roles read and insert; nothing updates or deletes a row. The fixed_asset row, its grants and its trigger are untouched.
-- The table is kept with the books by ludy_kernel.org_purge, as fixed_asset and depreciation_line are (apps/kernel/test/org-purge-coverage.ts KEPT, docs/runbooks/org-offboarding.md), so org_purge does not change.
-- The entity of a row is the entity of its asset (trigger b_legal_entity with legal_entity_fill, a writer naming another entity is refused) and le_scope narrows reads and writes to the entities the caller may
-- see, as on every finance table (#1280). Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_finance.fixed_asset_end_proposal (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  proposal_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  created_by uuid NOT NULL,
  PRIMARY KEY (org_id, id),
  CONSTRAINT fixed_asset_end_proposal_proposal_uq UNIQUE (org_id, proposal_id),
  CONSTRAINT fixed_asset_end_proposal_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT fixed_asset_end_proposal_asset_fk FOREIGN KEY (org_id, asset_id) REFERENCES ludy_finance.fixed_asset (org_id, id)
);
-- The foreign key to the legal entity (G3 fk-index), and the latest row of an asset (its key to the asset is served by this index too).
CREATE INDEX IF NOT EXISTS fixed_asset_end_proposal_entity_idx ON ludy_finance.fixed_asset_end_proposal (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS fixed_asset_end_proposal_asset_idx ON ludy_finance.fixed_asset_end_proposal (org_id, asset_id, created_at DESC, id DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.fixed_asset_end_proposal', true);
REVOKE ALL ON TABLE ludy_finance.fixed_asset_end_proposal FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.fixed_asset_end_proposal TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.fixed_asset_end_proposal;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id, asset_id ON ludy_finance.fixed_asset_end_proposal
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill('ludy_finance.fixed_asset', 'asset_id');
ALTER TABLE ludy_finance.fixed_asset_end_proposal ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.fixed_asset_end_proposal;
CREATE POLICY le_scope ON ludy_finance.fixed_asset_end_proposal AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- A row is accepted only for an asset that has ended: the end is what a proposal belongs to. SECURITY INVOKER, so the asset is read under the writer's row security: an asset the writer cannot see (another
-- org's, or an entity the writer is limited away from) is refused with the row-security error (42501) that the table's own policy would give, before the policy's check runs; an asset that is visible but has not
-- ended is a check violation (23514).
CREATE OR REPLACE FUNCTION ludy_finance.fixed_asset_end_proposal_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ended boolean;
BEGIN
  SELECT a.ended_month IS NOT NULL INTO v_ended
  FROM ludy_finance.fixed_asset a
  WHERE a.org_id = NEW.org_id AND a.id = NEW.asset_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'new row violates row-level security policy for table "fixed_asset_end_proposal"' USING ERRCODE = '42501', HINT = 'FIXED_ASSET_NOT_VISIBLE';
  END IF;
  IF NOT v_ended THEN
    RAISE EXCEPTION 'fixed asset % has not ended: no disposal proposal belongs to it', NEW.asset_id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.fixed_asset_end_proposal_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS fixed_asset_end_proposal_guard ON ludy_finance.fixed_asset_end_proposal;
CREATE TRIGGER fixed_asset_end_proposal_guard BEFORE INSERT ON ludy_finance.fixed_asset_end_proposal FOR EACH ROW EXECUTE FUNCTION ludy_finance.fixed_asset_end_proposal_guard();
