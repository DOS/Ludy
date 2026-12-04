-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Engage / CRM (issue #2172, review of #2167): cap the manage asks of one booking. ludy_crm.booking_manage_request had only the
-- API's per-IP budget, so someone holding one manage token could loop "move, refused, move" from many IPs, and each ask writes an
-- outbox event, a worker job and audit rows that go to the archive. A booking now takes at most 6 asks in any hour (the same
-- fixed-window idea as the 30 requests an hour of booking_request); the 7th is refused with SQLSTATE 54000, which the page answers 429.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS manage_ask_window_at timestamptz;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS manage_ask_count integer NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION ludy_crm.booking_manage_request(p_org text, p_type text, p_token text, p_action text, p_starts_at timestamptz)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_id uuid;
  v_token_revision integer;
  v_booking ludy_crm.booking;
  v_type ludy_crm.event_type;
  v_request uuid := ludy_kernel.uuid_v7();
  v_event uuid;
  v_window timestamptz;
  v_count integer;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('cancel', 'move') OR (p_action = 'move') <> (p_starts_at IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid manage request' USING ERRCODE = '22023';
  END IF;
  SELECT f.org_id, f.booking_id, f.token_revision INTO v_org, v_id, v_token_revision FROM ludy_crm.booking_manage_find(p_org, p_type, p_token) f;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT bk.* INTO v_booking FROM ludy_crm.booking bk WHERE bk.org_id = v_org AND bk.id = v_id FOR UPDATE;
  -- A booking that has started is no longer cancelled or moved from a link.
  IF v_booking.status <> 'confirmed' OR v_booking.revision <> v_token_revision OR v_booking.starts_at <= now() THEN
    RETURN NULL;
  END IF;
  IF p_action = 'move' THEN
    SELECT e.* INTO v_type FROM ludy_crm.event_type e WHERE e.org_id = v_org AND e.id = v_booking.event_type_id;
    IF NOT v_type.active OR p_starts_at < now() + pg_catalog.make_interval(mins => v_type.min_notice_min)
       OR p_starts_at > now() + pg_catalog.make_interval(days => v_type.horizon_days) THEN
      RAISE EXCEPTION 'this time is no longer offered' USING ERRCODE = '55000';
    END IF;
  END IF;
  -- The booking row is locked above, so the count holds against asks sent together. A window of an hour starts at the first ask.
  IF v_booking.manage_ask_window_at IS NULL OR v_booking.manage_ask_window_at <= now() - interval '1 hour' THEN
    v_window := now();
    v_count := 1;
  ELSIF v_booking.manage_ask_count >= 6 THEN
    RAISE EXCEPTION 'booking manage limit reached' USING ERRCODE = '54000';
  ELSE
    v_window := v_booking.manage_ask_window_at;
    v_count := v_booking.manage_ask_count + 1;
  END IF;
  UPDATE ludy_crm.booking bk
     SET manage_request_id = v_request, manage_action = p_action, manage_starts_at = p_starts_at, manage_requested_at = now(), manage_outcome = NULL,
         manage_ask_window_at = v_window, manage_ask_count = v_count
   WHERE bk.org_id = v_org AND bk.id = v_id;
  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (v_org, 'crm.booking.manage_requested', pg_catalog.jsonb_build_object('booking_id', v_id, 'request_id', v_request), 'system')
  RETURNING id INTO v_event;
  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_org, v_event);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  RETURN v_request;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.booking_manage_request(text, text, text, text, timestamptz) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_manage_request(text, text, text, text, timestamptz) TO ludy_app;
