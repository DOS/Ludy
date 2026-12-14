-- SPDX-License-Identifier: AGPL-3.0-only
-- Engage AI reply-draft value instrumentation (#7951): privacy-safe outcome and timing columns on
-- ludy_kernel.conversation_draft and ludy_kernel.conversation_message so an org can measure human-approved
-- AI draft value (coarse edit band, discard/retry outcomes, bounded active vs elapsed handling time) against
-- comparable manual replies by channel and intent, without storing any extra message text or weakening
-- human-approval or tenancy rules. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Coarse edit band, discard reason, retry flag, and bounded timing on conversation_draft
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_kernel.conversation_draft
  ADD COLUMN IF NOT EXISTS edit_band text
    CHECK (edit_band IS NULL OR edit_band IN ('unchanged', 'minor_edit', 'major_edit')),
  ADD COLUMN IF NOT EXISTS discard_reason text
    CHECK (discard_reason IS NULL OR discard_reason IN ('dismissed', 'retried', 'manual_reply', 'system_none')),
  ADD COLUMN IF NOT EXISTS is_retry boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS active_ms integer
    CHECK (active_ms IS NULL OR (active_ms >= 0 AND active_ms <= 1800000)),
  ADD COLUMN IF NOT EXISTS elapsed_ms integer
    CHECK (elapsed_ms IS NULL OR (elapsed_ms >= 0 AND elapsed_ms <= 604800000));

ALTER TABLE ludy_kernel.conversation_draft DROP CONSTRAINT IF EXISTS conversation_draft_edit_band_state;
ALTER TABLE ludy_kernel.conversation_draft ADD CONSTRAINT conversation_draft_edit_band_state
  CHECK (state = 'used' OR edit_band IS NULL);

ALTER TABLE ludy_kernel.conversation_draft DROP CONSTRAINT IF EXISTS conversation_draft_discard_reason_state;
ALTER TABLE ludy_kernel.conversation_draft ADD CONSTRAINT conversation_draft_discard_reason_state
  CHECK (state = 'discarded' OR discard_reason IS NULL);

ALTER TABLE ludy_kernel.conversation_draft DROP CONSTRAINT IF EXISTS conversation_draft_timing_order;
ALTER TABLE ludy_kernel.conversation_draft ADD CONSTRAINT conversation_draft_timing_order
  CHECK (active_ms IS NULL OR elapsed_ms IS NULL OR active_ms <= elapsed_ms);

GRANT UPDATE (edit_band, discard_reason, active_ms, elapsed_ms) ON ludy_kernel.conversation_draft TO ludy_tenant;

-- Bounded window lookup for aggregate draft outcome reports.
CREATE INDEX IF NOT EXISTS conversation_draft_decided_idx
  ON ludy_kernel.conversation_draft (org_id, decided_at DESC, id)
  WHERE decided_at IS NOT NULL;

-- Extend conversation_draft_guard() so members may only set the new outcome/timing fields while
-- deciding a draft (and is_retry on insert), never forging system_none or mutating a decided row.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_draft_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_same ludy_kernel.conversation_draft;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A row for another org is the tenant policy's to refuse (its own message), not this guard's.
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    IF v_actor IS NOT DISTINCT FROM 'user'
       AND (NEW.state <> 'requested' OR NEW.body IS NOT NULL OR NEW.source <> 'asked'
            OR NEW.requested_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
            OR NEW.edit_band IS NOT NULL OR NEW.discard_reason IS NOT NULL
            OR NEW.active_ms IS NOT NULL OR NEW.elapsed_ms IS NOT NULL) THEN
      RAISE EXCEPTION 'DRAFT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a member only asks for a draft: a request in their own name, with no text';
    END IF;
    RETURN NEW;
  END IF;
  -- The foreign key's own action when a member who asked is removed (ON DELETE SET NULL): the name goes, nothing else changes, whatever the draft's state.
  IF OLD.requested_by IS NOT NULL AND NEW.requested_by IS NULL THEN
    v_same := NEW;
    v_same.requested_by := OLD.requested_by;
    IF v_same IS NOT DISTINCT FROM OLD THEN
      RETURN NEW;
    END IF;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.conversation_id, NEW.channel_connection_id, NEW.kind, NEW.basis_seq, NEW.source, NEW.requested_by, NEW.tainted, NEW.is_retry, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.conversation_id, OLD.channel_connection_id, OLD.kind, OLD.basis_seq, OLD.source, OLD.requested_by, OLD.tainted, OLD.is_retry, OLD.created_at) THEN
    RAISE EXCEPTION 'DRAFT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a draft keeps its thread, its basis and its taint';
  END IF;
  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  IF OLD.state IN ('used', 'discarded', 'stale') THEN
    RAISE EXCEPTION 'DRAFT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a decided draft never changes';
  END IF;
  IF v_actor IS NOT DISTINCT FROM 'user' THEN
    -- A person decides: a live draft is used (with its lengths and optional edit_band/timing) or discarded
    -- (with human discard_reason and optional timing), a request is discarded, or a draft whose source is gone
    -- is made stale; never text, never live, never system_none.
    IF NEW.state NOT IN ('used', 'discarded', 'stale') OR NEW.body IS NOT NULL OR NEW.written_at IS DISTINCT FROM OLD.written_at
       OR (NEW.state = 'used' AND (OLD.state <> 'live' OR NEW.discard_reason IS NOT NULL))
       OR (NEW.state = 'discarded' AND (
            NEW.draft_length IS NOT NULL OR NEW.final_length IS NOT NULL OR NEW.edit_size IS NOT NULL
            OR NEW.edit_band IS NOT NULL
            OR (NEW.discard_reason IS NOT NULL AND NEW.discard_reason NOT IN ('dismissed', 'retried', 'manual_reply'))))
       OR (NEW.state = 'stale' AND (
            NEW.draft_length IS NOT NULL OR NEW.final_length IS NOT NULL OR NEW.edit_size IS NOT NULL
            OR NEW.edit_band IS NOT NULL OR NEW.discard_reason IS NOT NULL
            OR NEW.active_ms IS NOT NULL OR NEW.elapsed_ms IS NOT NULL)) THEN
      RAISE EXCEPTION 'DRAFT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a member decides about a draft; the text is the system''s';
    END IF;
  ELSIF v_actor IS NOT DISTINCT FROM 'system' THEN
    IF NEW.state = 'live' AND (OLD.state <> 'requested' OR NEW.edit_band IS NOT NULL OR NEW.discard_reason IS NOT NULL OR NEW.active_ms IS NOT NULL OR NEW.elapsed_ms IS NOT NULL) THEN
      RAISE EXCEPTION 'DRAFT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only a requested draft becomes live';
    END IF;
    IF NEW.state = 'discarded' AND NEW.discard_reason IS NOT NULL AND NEW.discard_reason <> 'system_none' THEN
      RAISE EXCEPTION 'DRAFT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'system discard only uses system_none';
    END IF;
  ELSIF v_actor IS NOT NULL THEN
    RAISE EXCEPTION 'DRAFT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'no actor but a member or the system writes a draft';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_draft_guard() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 2. Assist mode and bounded reply handling timing on conversation_message (insert-only)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_kernel.conversation_message
  ADD COLUMN IF NOT EXISTS reply_assist_mode text
    CHECK (reply_assist_mode IS NULL OR reply_assist_mode IN ('ai_draft', 'saved_reply', 'manual')),
  ADD COLUMN IF NOT EXISTS reply_draft_id uuid,
  ADD COLUMN IF NOT EXISTS reply_active_ms integer
    CHECK (reply_active_ms IS NULL OR (reply_active_ms >= 0 AND reply_active_ms <= 1800000)),
  ADD COLUMN IF NOT EXISTS reply_elapsed_ms integer
    CHECK (reply_elapsed_ms IS NULL OR (reply_elapsed_ms >= 0 AND reply_elapsed_ms <= 604800000));

ALTER TABLE ludy_kernel.conversation_message DROP CONSTRAINT IF EXISTS conversation_message_reply_assist_out;
ALTER TABLE ludy_kernel.conversation_message ADD CONSTRAINT conversation_message_reply_assist_out
  CHECK (reply_assist_mode IS NULL OR (direction = 'out' AND author_kind = 'member' AND NOT is_auto_reply));

ALTER TABLE ludy_kernel.conversation_message DROP CONSTRAINT IF EXISTS conversation_message_reply_draft_mode;
ALTER TABLE ludy_kernel.conversation_message ADD CONSTRAINT conversation_message_reply_draft_mode
  CHECK (reply_draft_id IS NULL OR reply_assist_mode = 'ai_draft');

ALTER TABLE ludy_kernel.conversation_message DROP CONSTRAINT IF EXISTS conversation_message_reply_timing_order;
ALTER TABLE ludy_kernel.conversation_message ADD CONSTRAINT conversation_message_reply_timing_order
  CHECK (reply_active_ms IS NULL OR reply_elapsed_ms IS NULL OR reply_active_ms <= reply_elapsed_ms);

ALTER TABLE ludy_kernel.conversation_message DROP CONSTRAINT IF EXISTS conversation_message_reply_timing_out;
ALTER TABLE ludy_kernel.conversation_message ADD CONSTRAINT conversation_message_reply_timing_out
  CHECK ((reply_active_ms IS NULL AND reply_elapsed_ms IS NULL) OR (direction = 'out' AND author_kind = 'member' AND NOT is_auto_reply));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.conversation_message'::pg_catalog.regclass
      AND conname = 'conversation_message_reply_draft_fk'
  ) THEN
    ALTER TABLE ludy_kernel.conversation_message
      ADD CONSTRAINT conversation_message_reply_draft_fk
      FOREIGN KEY (org_id, reply_draft_id)
      REFERENCES ludy_kernel.conversation_draft (org_id, id)
      ON DELETE SET NULL (reply_draft_id);
  END IF;
END $$;

-- Supporting index for the composite foreign key (conformance fk-index) and fast member-reply window reads.
CREATE INDEX IF NOT EXISTS conversation_message_reply_draft_idx
  ON ludy_kernel.conversation_message (org_id, reply_draft_id)
  WHERE reply_draft_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS conversation_message_member_replies_idx
  ON ludy_kernel.conversation_message (org_id, sent_at DESC, id)
  WHERE direction = 'out' AND author_kind = 'member' AND NOT is_auto_reply;
