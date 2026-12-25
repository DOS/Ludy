-- SPDX-License-Identifier: AGPL-3.0-only
-- Read-only invite org lookup for pre-lock billing seat ceiling resolution (Issue #12738, Slice 1C, Section 4.3).
-- Mirrors ludy_kernel.invite_role_key (20261123010000_crove_kernel_invite_role.sql): calls invite_for_user with
-- p_lock = false (zero row locks) and returns NULL on any P0001 invite refusal (invalid, mismatched email,
-- unconfirmed email, expired, revoked, or used token) so org_id is never leaked.

CREATE OR REPLACE FUNCTION ludy_kernel.invite_org_id(p_user_id uuid, p_token text, p_upstream boolean)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_invite ludy_kernel.member_invite;
BEGIN
  BEGIN
    v_invite := ludy_kernel.invite_for_user(p_user_id, p_token, false, p_upstream);
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN NULL;
  END;
  RETURN v_invite.org_id;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.invite_org_id(uuid, text, boolean)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.invite_org_id(uuid, text, boolean) TO ludy_app;
