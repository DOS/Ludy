-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #6178: per-member write-once dismissal marker for the first-use sample meeting.
-- ludy_meetings.sample_dismissal: one row per member who removed the sample card (no row, sample shown while the member sees an empty Meetings list; once inserted, never comes back).
-- Strictly private to its member in a user context; UPDATE and DELETE are revoked from runtime roles (append-only dismissal). Viewer role cannot insert.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_meetings.sample_dismissal (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  user_id uuid NOT NULL,
  dismissed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT sample_dismissal_user_uq UNIQUE (org_id, user_id),
  CONSTRAINT sample_dismissal_member_fk FOREIGN KEY (org_id, user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE
);

SELECT ludy_kernel.apply_tenant_rls('ludy_meetings.sample_dismissal', true);
REVOKE ALL ON TABLE ludy_meetings.sample_dismissal FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_meetings.sample_dismissal TO ludy_tenant;

DROP POLICY IF EXISTS sample_dismissal_own ON ludy_meetings.sample_dismissal;
CREATE POLICY sample_dismissal_own ON ludy_meetings.sample_dismissal AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (ludy_kernel.ctx_actor_type() = 'user' AND user_id = (SELECT ludy_kernel.ctx_user_id()))
  WITH CHECK (
    ludy_kernel.ctx_actor_type() = 'user'
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member tm
      WHERE tm.org_id = ludy_meetings.sample_dismissal.org_id
        AND tm.user_id = ludy_meetings.sample_dismissal.user_id
        AND tm.role IN ('owner', 'admin', 'member')
    )
  );
