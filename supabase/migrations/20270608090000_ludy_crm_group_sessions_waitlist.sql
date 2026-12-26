-- SPDX-License-Identifier: AGPL-3.0-only
-- Group Classes, Workshops, and Capacity-Capped Event Registrations with Waitlist (Issue #12628, Wave H2):
--   1. Adds `max_attendees` (default 1, CHECK 1..500) and `waitlist_enabled` (default false) to `ludy_crm.event_type`
--      so all existing 1-on-1 event types keep their exact behavior with zero setup.
--   2. Creates tenant tables `ludy_crm.group_session` and `ludy_crm.group_session_registration`
--      (`org_id`, `PRIMARY KEY (org_id, id)`, composite `(org_id, ...)` FKs with covering indexes,
--      `NUMERIC(20,4)` deposit amount, `apply_tenant_rls`, unique active email per session, unique token hash).
--   3. Extends `ludy_crm.booking_page(text,text,timestamptz,timestamptz)` (carrying forward
--      `20270608010000_ludy_crm_csat_testimonials.sql` verbatim) to expose `maxAttendees`, `waitlistEnabled`,
--      and zero-PII upcoming `sessions` (`remainingSeats`/`maxAttendees` only) when `max_attendees > 1`.
--   4. Adds atomic `ludy_app`-only `SECURITY DEFINER` public RPCs (`group_session_public_register`,
--      `group_session_public_status`, `group_session_public_cancel`) delegating `org_app_on('crm')` to
--      `ludy_crm.booking_event_type(text,text)` with `FOR UPDATE` seat locking to prevent concurrent oversell.
--   5. Restates `ludy_kernel.org_purge(integer)` verbatim from `20270608070000_ludy_projects_punch_handover.sql`
--      deleting `ludy_crm.group_session_registration` and `ludy_crm.group_session` ahead of parents.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Extend ludy_crm.event_type with capacity and waitlist defaults (1-on-1 unchanged)
-- ============================================================================
ALTER TABLE ludy_crm.event_type
  ADD COLUMN IF NOT EXISTS max_attendees integer NOT NULL DEFAULT 1;

ALTER TABLE ludy_crm.event_type
  ADD COLUMN IF NOT EXISTS waitlist_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE ludy_crm.event_type DROP CONSTRAINT IF EXISTS event_type_max_attendees_range;
ALTER TABLE ludy_crm.event_type
  ADD CONSTRAINT event_type_max_attendees_range
  CHECK (max_attendees BETWEEN 1 AND 500);

ALTER TABLE ludy_crm.event_type DROP CONSTRAINT IF EXISTS event_type_waitlist_requires_group;
ALTER TABLE ludy_crm.event_type
  ADD CONSTRAINT event_type_waitlist_requires_group
  CHECK (NOT waitlist_enabled OR max_attendees > 1);

-- ============================================================================
-- 2. ludy_crm.group_session
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.group_session (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  event_type_id uuid NOT NULL,
  host_user_id uuid NOT NULL,
  calendar_event_id uuid,
  title text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 160),
  description text CHECK (description IS NULL OR pg_catalog.char_length(description) <= 2000),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  max_attendees integer NOT NULL CHECK (max_attendees BETWEEN 1 AND 500),
  waitlist_enabled boolean NOT NULL DEFAULT false,
  location_kind text NOT NULL DEFAULT 'in_person' CHECK (location_kind IN ('in_person', 'phone', 'video', 'google_meet')),
  location_text text CHECK (location_text IS NULL OR pg_catalog.char_length(location_text) <= 500),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled', 'completed')),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  created_by uuid NOT NULL REFERENCES ludy_kernel.user_account (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT group_session_event_type_fk
    FOREIGN KEY (org_id, event_type_id) REFERENCES ludy_crm.event_type (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT group_session_calendar_event_fk
    FOREIGN KEY (org_id, calendar_event_id) REFERENCES ludy_kernel.calendar_event (org_id, id) ON DELETE SET NULL (calendar_event_id),
  CONSTRAINT group_session_time_bounds
    CHECK (ends_at > starts_at),
  CONSTRAINT group_session_cancel_meta
    CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_crm_group_session_org_type_starts
  ON ludy_crm.group_session (org_id, event_type_id, starts_at ASC);

CREATE INDEX IF NOT EXISTS idx_crm_group_session_org_status_starts
  ON ludy_crm.group_session (org_id, status, starts_at ASC, id DESC);

CREATE INDEX IF NOT EXISTS idx_crm_group_session_org_host
  ON ludy_crm.group_session (org_id, host_user_id, starts_at ASC);

CREATE INDEX IF NOT EXISTS idx_crm_group_session_org_calendar
  ON ludy_crm.group_session (org_id, calendar_event_id)
  WHERE calendar_event_id IS NOT NULL;

-- migration-lint: cross-module #12628 apply standard tenant RLS to ludy_crm.group_session
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.group_session');

REVOKE ALL ON ludy_crm.group_session FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ludy_crm.group_session TO ludy_tenant;

-- ============================================================================
-- 3. ludy_crm.group_session_registration
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.group_session_registration (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  session_id uuid NOT NULL,
  party_id uuid,
  visitor_name text CHECK (visitor_name IS NULL OR pg_catalog.char_length(visitor_name) <= 160),
  email text CHECK (email IS NULL OR pg_catalog.char_length(email) <= 320),
  phone text CHECK (phone IS NULL OR pg_catalog.char_length(phone) <= 40),
  note text CHECK (note IS NULL OR pg_catalog.char_length(note) <= 1000),
  status text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'waitlisted', 'cancelled', 'checked_in', 'no_show')),
  source text NOT NULL DEFAULT 'public' CHECK (source IN ('public', 'staff')),
  waitlist_position integer CHECK (waitlist_position IS NULL OR waitlist_position >= 1),
  service_pack_id uuid,
  credit_ledger_id uuid,
  deposit_status text NOT NULL DEFAULT 'none' CHECK (deposit_status IN ('none', 'pending', 'paid', 'waived')),
  deposit_amount numeric(20,4) CHECK (deposit_amount IS NULL OR deposit_amount > 0),
  deposit_currency text REFERENCES ludy_kernel.currency (code),
  deposit_payment_code text CHECK (deposit_payment_code IS NULL OR deposit_payment_code ~ '^LUDYGS[A-Z0-9]{6,10}$'),
  deposit_expires_at timestamptz,
  deposit_paid_at timestamptz,
  request_token_sha256 bytea CHECK (request_token_sha256 IS NULL OR pg_catalog.octet_length(request_token_sha256) = 32),
  checked_in_at timestamptz,
  checked_in_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  promoted_at timestamptz,
  promoted_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  waitlist_offered_at timestamptz,
  waitlist_offered_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  cancel_reason text CHECK (cancel_reason IS NULL OR cancel_reason IN ('hold_expired', 'guest', 'staff', 'erased')),
  created_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT group_session_reg_session_fk
    FOREIGN KEY (org_id, session_id) REFERENCES ludy_crm.group_session (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT group_session_reg_party_fk
    FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE SET NULL (party_id),
  CONSTRAINT group_session_reg_pack_fk
    FOREIGN KEY (org_id, service_pack_id) REFERENCES ludy_crm.customer_service_pack (org_id, id) ON DELETE SET NULL (service_pack_id),
  CONSTRAINT group_session_reg_ledger_fk
    FOREIGN KEY (org_id, credit_ledger_id) REFERENCES ludy_crm.session_credit_ledger (org_id, id) ON DELETE SET NULL (credit_ledger_id),
  CONSTRAINT group_session_reg_deposit_coherence
    CHECK (
      (deposit_status = 'none' AND deposit_amount IS NULL AND deposit_currency IS NULL AND deposit_payment_code IS NULL AND deposit_expires_at IS NULL AND deposit_paid_at IS NULL)
      OR (deposit_status <> 'none' AND deposit_amount IS NOT NULL AND deposit_currency = 'VND' AND deposit_payment_code IS NOT NULL)
    ),
  CONSTRAINT group_session_reg_waitlist_pos_coherence
    CHECK (status <> 'waitlisted' OR waitlist_position IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_crm_group_session_reg_org_session_status
  ON ludy_crm.group_session_registration (org_id, session_id, status, waitlist_position NULLS LAST, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_crm_group_session_reg_org_party
  ON ludy_crm.group_session_registration (org_id, party_id)
  WHERE party_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_group_session_reg_org_pack
  ON ludy_crm.group_session_registration (org_id, service_pack_id)
  WHERE service_pack_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_group_session_reg_org_ledger
  ON ludy_crm.group_session_registration (org_id, credit_ledger_id)
  WHERE credit_ledger_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_group_session_reg_active_email_uq
  ON ludy_crm.group_session_registration (org_id, session_id, pg_catalog.lower(email))
  WHERE status IN ('confirmed', 'waitlisted', 'checked_in', 'no_show') AND email IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_group_session_reg_token_uq
  ON ludy_crm.group_session_registration (org_id, request_token_sha256)
  WHERE request_token_sha256 IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_group_session_reg_deposit_code_uq
  ON ludy_crm.group_session_registration (org_id, deposit_payment_code)
  WHERE deposit_payment_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_group_session_reg_org_session_cancelled
  ON ludy_crm.group_session_registration (org_id, session_id, cancelled_at DESC)
  WHERE status = 'cancelled';

-- migration-lint: cross-module #12628 apply standard tenant RLS to ludy_crm.group_session_registration
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.group_session_registration');

REVOKE ALL ON ludy_crm.group_session_registration FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ludy_crm.group_session_registration TO ludy_tenant;

-- ============================================================================
-- 4. Restate ludy_crm.booking_page(text,text,timestamptz,timestamptz) verbatim
--    from 20270608010000_ludy_crm_csat_testimonials.sql, adding maxAttendees,
--    waitlistEnabled, and zero-PII upcoming group sessions when max_attendees > 1.
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_crm.booking_page(p_org text, p_type text, p_from timestamptz, p_to timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_name text;
  v_type_id uuid;
  v_type ludy_crm.event_type;
  v_zns_available boolean;
  v_sessions jsonb := '[]'::jsonb;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to - p_from > interval '62 days' THEN
    RAISE EXCEPTION 'invalid range' USING ERRCODE = '22023';
  END IF;
  SELECT b.org_id, b.org_name, b.event_type_id INTO v_org, v_name, v_type_id FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT e.* INTO v_type FROM ludy_crm.event_type e WHERE e.org_id = v_org AND e.id = v_type_id;
  SELECT
    COALESCE(t.localization_pack, 'vn') = 'vn'
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.channel_connection cc
      WHERE cc.org_id = t.org_id
        AND cc.provider = 'zalo_oa'
        AND cc.status = 'active'
    )
  INTO v_zns_available
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_org;

  IF v_type.max_attendees > 1 THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', s.id,
          'title', s.title,
          'description', s.description,
          'startsAt', s.starts_at,
          'endsAt', s.ends_at,
          'locationKind', s.location_kind,
          'maxAttendees', s.max_attendees,
          'confirmedCount', s.confirmed_count,
          'remainingSeats', GREATEST(0, s.max_attendees - s.confirmed_count),
          'waitlistEnabled', s.waitlist_enabled,
          'waitlistCount', s.waitlist_count,
          'isFull', s.confirmed_count >= s.max_attendees,
          'joinsWaitlist', s.waitlist_enabled AND (s.confirmed_count >= s.max_attendees OR s.waitlist_count > 0)
        )
        ORDER BY s.starts_at ASC, s.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_sessions
    FROM (
      SELECT
        gs.id,
        gs.title,
        gs.description,
        gs.starts_at,
        gs.ends_at,
        gs.location_kind,
        gs.max_attendees,
        gs.waitlist_enabled,
        (
          SELECT pg_catalog.count(*)::integer
          FROM ludy_crm.group_session_registration r
          WHERE r.org_id = v_org
            AND r.session_id = gs.id
            AND r.status IN ('confirmed', 'checked_in', 'no_show')
            AND NOT (r.status = 'confirmed' AND r.deposit_status = 'pending' AND r.deposit_expires_at IS NOT NULL AND r.deposit_expires_at <= pg_catalog.now())
        ) AS confirmed_count,
        (
          SELECT pg_catalog.count(*)::integer
          FROM ludy_crm.group_session_registration r
          WHERE r.org_id = v_org
            AND r.session_id = gs.id
            AND r.status = 'waitlisted'
        ) AS waitlist_count
      FROM ludy_crm.group_session gs
      WHERE gs.org_id = v_org
        AND gs.event_type_id = v_type.id
        AND gs.status = 'scheduled'
        AND gs.starts_at >= p_from
        AND gs.starts_at < p_to
        AND gs.starts_at > pg_catalog.now()
      ORDER BY gs.starts_at ASC, gs.id ASC
      LIMIT 120
    ) s;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_name,
    'znsAvailable', COALESCE(v_zns_available, false),
    'eventType', pg_catalog.jsonb_build_object(
      'slug', v_type.slug, 'title', v_type.title, 'description', v_type.description, 'durationMin', v_type.duration_min,
      'bufferBeforeMin', v_type.buffer_before_min, 'bufferAfterMin', v_type.buffer_after_min, 'minNoticeMin', v_type.min_notice_min,
      'horizonDays', v_type.horizon_days, 'dailyLimit', v_type.daily_limit, 'locationKind', v_type.location_kind,
      'maxAttendees', v_type.max_attendees, 'waitlistEnabled', v_type.waitlist_enabled,
      'depositRequired', v_type.deposit_required,
      'depositAmount', CASE WHEN v_type.deposit_required AND v_type.deposit_amount IS NOT NULL
        THEN pg_catalog.trim_scale(v_type.deposit_amount)::text ELSE NULL END,
      'depositCurrency', CASE WHEN v_type.deposit_required THEN v_type.deposit_currency ELSE NULL END,
      'depositHoldMinutes', v_type.deposit_hold_minutes),
    'assignment', v_type.assignment,
    'hours', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('weekday', r.weekday, 'start', r.start_minute, 'end', r.end_minute, 'timeZone', r.time_zone)
        ORDER BY r.weekday, r.start_minute)
      FROM ludy_kernel.availability_rule r WHERE r.org_id = v_org AND r.user_id = v_type.host_user_id), '[]'::jsonb),
    'busy', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(ev.starts_at, ev.ends_at) ORDER BY ev.starts_at)
      FROM ludy_kernel.calendar_event ev
      WHERE ev.org_id = v_org AND ev.user_id = v_type.host_user_id AND ev.status = 'active'
        AND ev.starts_at < p_to AND ev.starts_at > p_from - interval '31 days' AND ev.ends_at > p_from), '[]'::jsonb),
    'hosts', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'hours', coalesce((
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('weekday', r.weekday, 'start', r.start_minute, 'end', r.end_minute, 'timeZone', r.time_zone)
            ORDER BY r.weekday, r.start_minute)
          FROM ludy_kernel.availability_rule r WHERE r.org_id = v_org AND r.user_id = h.user_id), '[]'::jsonb),
        'busy', coalesce((
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(ev.starts_at, ev.ends_at) ORDER BY ev.starts_at)
          FROM ludy_kernel.calendar_event ev
          WHERE ev.org_id = v_org AND ev.user_id = h.user_id AND ev.status = 'active'
            AND ev.starts_at < p_to AND ev.starts_at > p_from - interval '31 days' AND ev.ends_at > p_from), '[]'::jsonb))
        ORDER BY h.position)
      FROM pg_catalog.unnest(ARRAY[v_type.host_user_id] OPERATOR(pg_catalog.||) v_type.co_host_user_ids) WITH ORDINALITY AS h (user_id, position)
      JOIN ludy_kernel.tenant_member m ON m.org_id = v_org AND m.user_id = h.user_id AND m.role IN ('owner', 'admin', 'member')), '[]'::jsonb),
    -- Count both confirmed bookings and active awaiting_deposit holds toward the type's daily limit (#12388).
    'booked', coalesce((
      SELECT pg_catalog.jsonb_agg(bk.starts_at ORDER BY bk.starts_at)
      FROM ludy_crm.booking bk
      WHERE bk.org_id = v_org AND bk.event_type_id = v_type.id AND bk.status IN ('confirmed', 'awaiting_deposit')
        AND bk.starts_at >= p_from - interval '1 day' AND bk.starts_at < p_to + interval '1 day'), '[]'::jsonb),
    'sessions', v_sessions,
    'testimonials', ludy_crm.public_verified_testimonials(v_org, 4, NULL));
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) TO ludy_app;

-- ============================================================================
-- 5. Public atomic SECURITY DEFINER RPCs for group session registration, status,
--    and self-cancel (all delegating org_app_on('crm') to booking_event_type)
-- ============================================================================
-- migration-lint: cross-module #12628 public group session registration reads finance VietQR candidates when finance app is active
CREATE OR REPLACE FUNCTION ludy_crm.group_session_public_register(
  p_org text,
  p_type text,
  p_session_id uuid,
  p_name text,
  p_email text,
  p_phone text,
  p_note text,
  p_token_hash bytea
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_type_id uuid;
  v_type ludy_crm.event_type;
  v_session ludy_crm.group_session;
  v_name text := pg_catalog.btrim(COALESCE(p_name, ''));
  v_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_phone text := NULLIF(pg_catalog.btrim(COALESCE(p_phone, '')), '');
  v_note text := NULLIF(pg_catalog.btrim(COALESCE(p_note, '')), '');
  v_hourly_count integer;
  v_confirmed integer;
  v_waitlist_count integer;
  v_status text;
  v_waitlist_pos integer := NULL;
  v_reg_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_dep_status text := 'none';
  v_dep_amount numeric(20,4) := NULL;
  v_dep_currency text := NULL;
  v_dep_code text := NULL;
  v_dep_expires_at timestamptz := NULL;
  v_attempt integer := 0;
  v_finance_on boolean := false;
  v_default_entity_id uuid;
  v_vietqr_candidates jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_bank_note text := NULL;
  v_deposit jsonb := NULL;
BEGIN
  IF p_session_id IS NULL
     OR p_token_hash IS NULL
     OR pg_catalog.octet_length(p_token_hash) <> 32
     OR pg_catalog.char_length(v_name) NOT BETWEEN 1 AND 160
     OR pg_catalog.char_length(v_email) NOT BETWEEN 3 AND 320
     OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
     OR (v_phone IS NOT NULL AND pg_catalog.char_length(v_phone) > 40)
     OR (v_note IS NOT NULL AND pg_catalog.char_length(v_note) > 1000) THEN
    RAISE EXCEPTION 'invalid registration input' USING ERRCODE = '22023';
  END IF;

  SELECT b.org_id, b.event_type_id INTO v_org, v_type_id
  FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT e.* INTO v_type
  FROM ludy_crm.event_type e
  WHERE e.org_id = v_org AND e.id = v_type_id;
  IF v_type.id IS NULL OR v_type.max_attendees <= 1 THEN
    RETURN NULL;
  END IF;

  -- Lock the group session row exclusively so concurrent registrations can never oversell max_attendees.
  SELECT gs.* INTO v_session
  FROM ludy_crm.group_session gs
  WHERE gs.org_id = v_org
    AND gs.id = p_session_id
    AND gs.event_type_id = v_type.id
  FOR UPDATE;
  IF v_session.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_session.status <> 'scheduled' OR v_session.starts_at <= v_now THEN
    RAISE EXCEPTION 'GROUP_SESSION_CLOSED' USING ERRCODE = '55000';
  END IF;

  -- Expire any overdue unpaid deposit holds on this locked session before counting seats.
  UPDATE ludy_crm.group_session_registration
  SET status = 'cancelled',
      cancelled_at = v_now,
      cancel_reason = 'hold_expired',
      updated_at = v_now
  WHERE org_id = v_org
    AND session_id = v_session.id
    AND status = 'confirmed'
    AND deposit_status = 'pending'
    AND deposit_expires_at IS NOT NULL
    AND deposit_expires_at <= v_now;

  -- Per-event-type hourly abuse cap across public registrations.
  SELECT pg_catalog.count(*)::integer INTO v_hourly_count
  FROM ludy_crm.group_session_registration r
  JOIN ludy_crm.group_session s ON s.org_id = r.org_id AND s.id = r.session_id
  WHERE r.org_id = v_org
    AND s.event_type_id = v_type.id
    AND r.source = 'public'
    AND r.created_at >= v_now - interval '1 hour';
  IF v_hourly_count >= 120 THEN
    RAISE EXCEPTION 'GROUP_SESSION_RATE_LIMITED' USING ERRCODE = '54000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ludy_crm.group_session_registration r
    WHERE r.org_id = v_org
      AND r.session_id = v_session.id
      AND r.status IN ('confirmed', 'waitlisted', 'checked_in', 'no_show')
      AND r.email IS NOT NULL
      AND pg_catalog.lower(r.email) = v_email
  ) THEN
    RAISE EXCEPTION 'GROUP_SESSION_ALREADY_REGISTERED' USING ERRCODE = '23505';
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE r.status IN ('confirmed', 'checked_in', 'no_show'))::integer,
    pg_catalog.count(*) FILTER (WHERE r.status = 'waitlisted')::integer
  INTO v_confirmed, v_waitlist_count
  FROM ludy_crm.group_session_registration r
  WHERE r.org_id = v_org
    AND r.session_id = v_session.id;

  IF v_confirmed < v_session.max_attendees AND (NOT v_session.waitlist_enabled OR v_waitlist_count = 0) THEN
    v_status := 'confirmed';
    v_confirmed := v_confirmed + 1;
    IF v_type.deposit_required AND v_type.deposit_amount IS NOT NULL AND v_type.deposit_amount > 0 THEN
      v_dep_status := 'pending';
      v_dep_amount := v_type.deposit_amount;
      v_dep_currency := COALESCE(v_type.deposit_currency, 'VND');
      v_dep_expires_at := v_now + pg_catalog.make_interval(mins => GREATEST(1, COALESCE(v_type.deposit_hold_minutes, 30)));
      LOOP
        v_attempt := v_attempt + 1;
        v_dep_code := 'LUDYGS' || pg_catalog.upper(pg_catalog.substr(pg_catalog.replace(ludy_kernel.uuid_v7()::text, '-', ''), 25, 8));
        EXIT WHEN NOT EXISTS (
          SELECT 1
          FROM ludy_crm.group_session_registration r
          WHERE r.org_id = v_org AND r.deposit_payment_code = v_dep_code
        ) OR v_attempt >= 8;
      END LOOP;
    END IF;
  ELSIF v_session.waitlist_enabled THEN
    v_status := 'waitlisted';
    SELECT COALESCE(pg_catalog.max(r.waitlist_position), 0) + 1
    INTO v_waitlist_pos
    FROM ludy_crm.group_session_registration r
    WHERE r.org_id = v_org
      AND r.session_id = v_session.id;
  ELSE
    RAISE EXCEPTION 'GROUP_SESSION_FULL' USING ERRCODE = '55000';
  END IF;

  INSERT INTO ludy_crm.group_session_registration (
    org_id,
    session_id,
    visitor_name,
    email,
    phone,
    note,
    status,
    source,
    waitlist_position,
    deposit_status,
    deposit_amount,
    deposit_currency,
    deposit_payment_code,
    deposit_expires_at,
    request_token_sha256
  )
  VALUES (
    v_org,
    v_session.id,
    v_name,
    v_email,
    v_phone,
    v_note,
    v_status,
    'public',
    v_waitlist_pos,
    v_dep_status,
    v_dep_amount,
    v_dep_currency,
    v_dep_code,
    v_dep_expires_at,
    p_token_hash
  )
  RETURNING id INTO v_reg_id;

  IF v_dep_status = 'pending' AND v_dep_amount IS NOT NULL AND v_dep_code IS NOT NULL THEN
    v_finance_on := ludy_kernel.org_app_on(v_org, 'finance');
    IF v_finance_on THEN
      SELECT le.id INTO v_default_entity_id
      FROM ludy_kernel.legal_entity le
      WHERE le.org_id = v_org AND le.is_default = true
      LIMIT 1;

      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number))
      INTO v_vietqr_candidates
      FROM (
        SELECT b.bank_code, b.account_number
        FROM ludy_finance.bank_account_number b
        WHERE b.org_id = v_org
          AND (v_default_entity_id IS NULL OR b.legal_entity_id = v_default_entity_id)
          AND b.bank_code IS NOT NULL
          AND pg_catalog.left(b.bank_account, 4) <> '1122'
        ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
        LIMIT 10
      ) c;
      IF v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
        v_vietqr := pg_catalog.jsonb_build_object(
          'status', 'pending',
          'transferCode', v_dep_code,
          'amount', pg_catalog.trim_scale(v_dep_amount)::text,
          'currency', v_dep_currency,
          'candidates', v_vietqr_candidates,
          'paidAt', NULL
        );
      END IF;
    END IF;
    SELECT s.bank_note INTO v_bank_note
    FROM ludy_crm.quote_setting s
    WHERE s.org_id = v_org;

    v_deposit := pg_catalog.jsonb_build_object(
      'status', v_dep_status,
      'amount', pg_catalog.trim_scale(v_dep_amount)::text,
      'currency', v_dep_currency,
      'paymentCode', v_dep_code,
      'expiresAt', CASE WHEN v_dep_expires_at IS NOT NULL
        THEN pg_catalog.to_char(v_dep_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paidAt', NULL,
      'bankNote', v_bank_note,
      'vietQr', v_vietqr
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'registrationId', v_reg_id,
    'sessionId', v_session.id,
    'title', v_session.title,
    'startsAt', v_session.starts_at,
    'endsAt', v_session.ends_at,
    'locationKind', v_session.location_kind,
    'locationText', CASE WHEN v_status = 'confirmed' AND v_dep_status IN ('none', 'paid', 'waived') THEN v_session.location_text ELSE NULL END,
    'status', v_status,
    'waitlistPosition', v_waitlist_pos,
    'maxAttendees', v_session.max_attendees,
    'confirmedCount', v_confirmed,
    'remainingSeats', GREATEST(0, v_session.max_attendees - v_confirmed),
    'deposit', v_deposit
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.group_session_public_register(text, text, uuid, text, text, text, text, bytea) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.group_session_public_register(text, text, uuid, text, text, text, text, bytea) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.group_session_public_register(text, text, uuid, text, text, text, text, bytea) TO ludy_app;

-- migration-lint: cross-module #12628 public group session status reads finance VietQR candidates when finance app is active
CREATE OR REPLACE FUNCTION ludy_crm.group_session_public_status(
  p_org text,
  p_type text,
  p_token_hash bytea
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_type_id uuid;
  v_reg ludy_crm.group_session_registration;
  v_session ludy_crm.group_session;
  v_now timestamptz := pg_catalog.now();
  v_hold_expired boolean := false;
  v_effective_status text;
  v_effective_cancelled_at timestamptz;
  v_confirmed integer;
  v_finance_on boolean := false;
  v_default_entity_id uuid;
  v_vietqr_candidates jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_bank_note text := NULL;
  v_deposit jsonb := NULL;
BEGIN
  IF p_token_hash IS NULL OR pg_catalog.octet_length(p_token_hash) <> 32 THEN
    RETURN NULL;
  END IF;

  SELECT b.org_id, b.event_type_id INTO v_org, v_type_id
  FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT r.* INTO v_reg
  FROM ludy_crm.group_session_registration r
  JOIN ludy_crm.group_session gs ON gs.org_id = r.org_id AND gs.id = r.session_id
  WHERE r.org_id = v_org
    AND gs.event_type_id = v_type_id
    AND r.request_token_sha256 = p_token_hash
  LIMIT 1;
  IF v_reg.id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT gs.* INTO v_session
  FROM ludy_crm.group_session gs
  WHERE gs.org_id = v_org AND gs.id = v_reg.session_id;

  v_hold_expired := (
    v_reg.status = 'confirmed'
    AND v_reg.deposit_status = 'pending'
    AND v_reg.deposit_expires_at IS NOT NULL
    AND v_reg.deposit_expires_at <= v_now
  );
  v_effective_status := CASE WHEN v_hold_expired THEN 'cancelled' ELSE v_reg.status END;
  v_effective_cancelled_at := CASE WHEN v_hold_expired THEN v_reg.deposit_expires_at ELSE v_reg.cancelled_at END;

  SELECT pg_catalog.count(*)::integer INTO v_confirmed
  FROM ludy_crm.group_session_registration r
  WHERE r.org_id = v_org
    AND r.session_id = v_session.id
    AND r.status IN ('confirmed', 'checked_in', 'no_show')
    AND NOT (r.status = 'confirmed' AND r.deposit_status = 'pending' AND r.deposit_expires_at IS NOT NULL AND r.deposit_expires_at <= v_now);

  IF v_reg.deposit_status <> 'none' AND v_reg.deposit_amount IS NOT NULL AND v_reg.deposit_payment_code IS NOT NULL THEN
    IF v_reg.deposit_status = 'paid' THEN
      v_vietqr := pg_catalog.jsonb_build_object(
        'status', 'paid',
        'transferCode', v_reg.deposit_payment_code,
        'amount', pg_catalog.trim_scale(v_reg.deposit_amount)::text,
        'currency', COALESCE(v_reg.deposit_currency, 'VND'),
        'bankCode', NULL,
        'accountNumber', NULL,
        'paidAt', CASE WHEN v_reg.deposit_paid_at IS NOT NULL
          THEN pg_catalog.to_char(v_reg.deposit_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END
      );
    ELSIF v_reg.deposit_status = 'pending'
      AND v_effective_status IN ('confirmed', 'checked_in')
      AND v_session.status = 'scheduled'
      AND (v_reg.deposit_expires_at IS NULL OR v_reg.deposit_expires_at > v_now) THEN
      v_finance_on := ludy_kernel.org_app_on(v_org, 'finance');
      IF v_finance_on THEN
        SELECT le.id INTO v_default_entity_id
        FROM ludy_kernel.legal_entity le
        WHERE le.org_id = v_org AND le.is_default = true
        LIMIT 1;

        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number))
        INTO v_vietqr_candidates
        FROM (
          SELECT b.bank_code, b.account_number
          FROM ludy_finance.bank_account_number b
          WHERE b.org_id = v_org
            AND (v_default_entity_id IS NULL OR b.legal_entity_id = v_default_entity_id)
            AND b.bank_code IS NOT NULL
            AND pg_catalog.left(b.bank_account, 4) <> '1122'
          ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
          LIMIT 10
        ) c;
        IF v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
          v_vietqr := pg_catalog.jsonb_build_object(
            'status', 'pending',
            'transferCode', v_reg.deposit_payment_code,
            'amount', pg_catalog.trim_scale(v_reg.deposit_amount)::text,
            'currency', COALESCE(v_reg.deposit_currency, 'VND'),
            'candidates', v_vietqr_candidates,
            'paidAt', NULL
          );
        END IF;
      END IF;
      SELECT s.bank_note INTO v_bank_note
      FROM ludy_crm.quote_setting s
      WHERE s.org_id = v_org;
    END IF;

    v_deposit := pg_catalog.jsonb_build_object(
      'status', v_reg.deposit_status,
      'amount', pg_catalog.trim_scale(v_reg.deposit_amount)::text,
      'currency', COALESCE(v_reg.deposit_currency, 'VND'),
      'paymentCode', v_reg.deposit_payment_code,
      'expiresAt', CASE WHEN v_reg.deposit_expires_at IS NOT NULL
        THEN pg_catalog.to_char(v_reg.deposit_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paidAt', CASE WHEN v_reg.deposit_paid_at IS NOT NULL
        THEN pg_catalog.to_char(v_reg.deposit_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'bankNote', v_bank_note,
      'vietQr', v_vietqr
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'sessionId', v_session.id,
    'title', v_session.title,
    'startsAt', v_session.starts_at,
    'endsAt', v_session.ends_at,
    'locationKind', v_session.location_kind,
    'locationText', CASE
      WHEN v_session.status <> 'cancelled'
        AND v_effective_status IN ('confirmed', 'checked_in')
        AND v_reg.deposit_status IN ('none', 'paid', 'waived')
      THEN v_session.location_text
      ELSE NULL
    END,
    'sessionStatus', v_session.status,
    'status', v_effective_status,
    'waitlistPosition', v_reg.waitlist_position,
    'checkedInAt', v_reg.checked_in_at,
    'cancelledAt', v_effective_cancelled_at,
    'maxAttendees', v_session.max_attendees,
    'confirmedCount', v_confirmed,
    'remainingSeats', GREATEST(0, v_session.max_attendees - v_confirmed),
    'deposit', v_deposit
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.group_session_public_status(text, text, bytea) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.group_session_public_status(text, text, bytea) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.group_session_public_status(text, text, bytea) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_crm.group_session_public_cancel(
  p_org text,
  p_type text,
  p_token_hash bytea
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_type_id uuid;
  v_reg ludy_crm.group_session_registration;
  v_session ludy_crm.group_session;
  v_confirmed integer;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token_hash IS NULL OR pg_catalog.octet_length(p_token_hash) <> 32 THEN
    RETURN NULL;
  END IF;

  SELECT b.org_id, b.event_type_id INTO v_org, v_type_id
  FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT r.* INTO v_reg
  FROM ludy_crm.group_session_registration r
  JOIN ludy_crm.group_session gs ON gs.org_id = r.org_id AND gs.id = r.session_id
  WHERE r.org_id = v_org
    AND gs.event_type_id = v_type_id
    AND r.request_token_sha256 = p_token_hash
  LIMIT 1;
  IF v_reg.id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT gs.* INTO v_session
  FROM ludy_crm.group_session gs
  WHERE gs.org_id = v_org AND gs.id = v_reg.session_id
  FOR UPDATE;

  SELECT r.* INTO v_reg
  FROM ludy_crm.group_session_registration r
  WHERE r.org_id = v_org AND r.id = v_reg.id
  FOR UPDATE;

  IF v_reg.status IN ('confirmed', 'waitlisted') THEN
    IF v_session.status <> 'scheduled' OR v_session.starts_at <= v_now THEN
      RAISE EXCEPTION 'GROUP_SESSION_CLOSED' USING ERRCODE = '55000';
    END IF;
    UPDATE ludy_crm.group_session_registration
    SET status = 'cancelled',
        waitlist_position = NULL,
        cancelled_at = v_now,
        cancel_reason = 'guest',
        updated_at = v_now
    WHERE org_id = v_org
      AND id = v_reg.id
      AND status IN ('confirmed', 'waitlisted')
    RETURNING * INTO v_reg;
  END IF;

  SELECT pg_catalog.count(*)::integer INTO v_confirmed
  FROM ludy_crm.group_session_registration r
  WHERE r.org_id = v_org
    AND r.session_id = v_session.id
    AND r.status IN ('confirmed', 'checked_in', 'no_show')
    AND NOT (r.status = 'confirmed' AND r.deposit_status = 'pending' AND r.deposit_expires_at IS NOT NULL AND r.deposit_expires_at <= v_now);

  RETURN pg_catalog.jsonb_build_object(
    'sessionId', v_session.id,
    'status', v_reg.status,
    'cancelledAt', v_reg.cancelled_at,
    'maxAttendees', v_session.max_attendees,
    'confirmedCount', v_confirmed,
    'remainingSeats', GREATEST(0, v_session.max_attendees - v_confirmed)
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.group_session_public_cancel(text, text, bytea) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.group_session_public_cancel(text, text, bytea) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.group_session_public_cancel(text, text, bytea) TO ludy_app;

-- ============================================================================
-- 6. Restate ludy_kernel.org_purge(integer) verbatim from
--    20270608020000_ludy_crm_referral_rewards.sql, adding
--    ludy_crm.group_session_registration and ludy_crm.group_session ahead of
--    ludy_crm.session_credit_ledger, ludy_crm.booking, ludy_crm.event_type,
--    and ludy_kernel.calendar_event (#12628).
-- ============================================================================
-- migration-lint: cross-module #12628 org_purge restates the full cross-module table list from 20270608020000_ludy_crm_referral_rewards.sql adding ludy_crm.group_session_registration and ludy_crm.group_session ahead of ludy_crm.session_credit_ledger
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
    'ludy_email.provider_event_pending', 'ludy_email.provider_account_secret', 'ludy_email.provider_account',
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
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection', 'ludy_sign.member_ca_connection',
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
    'ludy_kernel.saved_reply', 'ludy_kernel.web_chat_session', 'ludy_kernel.web_chat_widget', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_punch_item_photos', 'ludy_projects.project_punch_items', 'ludy_projects.project_handovers',
    'ludy_projects.project_material_receipt',
    'ludy_projects.project_subcontract_cert', 'ludy_projects.project_subcontract',
    'ludy_projects.project_site_log_photo', 'ludy_projects.project_site_log',
    'ludy_projects.project_deliverable_proof_pin', 'ludy_projects.project_deliverable_proof_revision', 'ludy_projects.project_deliverable_proof',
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
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.campaign_qr_scan_daily', 'ludy_social.campaign_qr',
    'ludy_social.landing_page_catalog_item', 'ludy_social.landing_page_submission', 'ludy_social.landing_page',
    'ludy_social.brand_voice',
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
  DELETE FROM ludy_crm.attribution_touch t WHERE t.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_crm.attribution_touch', v_n);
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
  DELETE FROM ludy_hr.employee_lifecycle_change elc WHERE elc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_lifecycle_change', v_n);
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
      UNION
      SELECT pr.storage_key AS k FROM ludy_projects.project_deliverable_proof_revision pr
      WHERE pr.org_id = v_org AND pr.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT slp.storage_key AS k FROM ludy_projects.project_site_log_photo slp
      WHERE slp.org_id = v_org AND slp.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pip.storage_key AS k FROM ludy_projects.project_punch_item_photos pip
      WHERE pip.org_id = v_org AND pip.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, coworker_key, external_agent_id)
  SELECT e.org_id, e.coworker_key, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org
    AND e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
    AND (e.external_agent_id IS NOT NULL OR e.status = 'active' OR e.removal_pending)
  ON CONFLICT DO NOTHING;

  UPDATE ludy_hr.payroll_employee pe SET manager_employee_id = NULL
  WHERE pe.org_id = v_org AND pe.manager_employee_id IS NOT NULL;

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

-- migration-lint: cross-module #12628 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12628 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12628 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12628 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
