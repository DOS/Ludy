-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign (issue #6110): ludy_sign.void_meeting_minutes_unsigned, the unsigned half of ludy_sign.cleanup_meeting_minutes_envelopes. Idempotent; applied files stay untouched.
--
-- The owner's erasure of a value (ludy_meetings.erase_void_minutes_envelopes, the next migration) voids the minutes envelopes of the rewritten meetings that nobody has signed, with the same locks in the same
-- order, the same guards and the same erased columns as the cleanup of a deleted meeting. It leaves the COMPLETED envelopes alone: the cleanup also freezes their readers (retained_reader_ids), which is right when
-- the meeting is gone and wrong for a meeting that stays, because a reader removed later would keep the envelope. The void_reason stays 'meeting_deleted' (the envelope guard allows that one value); the
-- signing event it appends says 'personal_data_erased'. No role can call it: only a definer of the owner reaches it.
--
-- An envelope on which ANY signer has already signed is a legal record (a person agreed to it; the signer row, the typed or drawn signature, the signed_at and the hash chain of signer_signed events all
-- refer to each other), whatever its status says: in_progress, or declined by a later signer. It is KEPT, never voided and never erased, and the caller counts it. Only an envelope with no signature is voided
-- (draft, sent, in progress with nobody signed) and erased; one that is already voided, declined or expired with no signature is erased too, and is not counted as voided by this call.
-- It answers the number of envelopes it voided, and the ids of the envelopes it erased and of their signers (which the erasure needs to drop the mail copies of the invitations; no text).

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_sign.void_meeting_minutes_unsigned(p_org_id uuid, p_meeting_id uuid)
RETURNS TABLE (voided integer, envelope_ids uuid[], signer_ids uuid[])
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_occurred_iso text := pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_candidate_ids uuid[] := '{}'::uuid[];
  v_unsigned_ids uuid[] := '{}'::uuid[];
  v_signer_ids uuid[] := '{}'::uuid[];
  v_voided integer := 0;
  v_env record;
  v_next_seq integer;
  v_prev_hash text;
  v_prev_json text;
  v_canonical text;
  v_event_hash text;
BEGIN
  voided := 0;
  envelope_ids := '{}'::uuid[];
  signer_ids := '{}'::uuid[];
  IF p_org_id IS NULL OR p_meeting_id IS NULL THEN
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_ctx_org IS NOT NULL AND v_ctx_org IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.current_setting('ludy.org_purge', true) = p_org_id::text THEN
    RETURN NEXT;
    RETURN;
  END IF;

  FOR v_env IN
    SELECT e.id, e.status
    FROM ludy_sign.envelope e
    WHERE e.org_id = p_org_id
      AND e.source_kind = 'meeting_minutes'
      AND e.source_id = p_meeting_id
    ORDER BY e.id
    FOR UPDATE OF e
  LOOP
    IF v_env.status <> 'completed' THEN
      v_candidate_ids := pg_catalog.array_append(v_candidate_ids, v_env.id);
    END IF;
  END LOOP;

  IF pg_catalog.array_length(v_candidate_ids, 1) IS NULL THEN
    RETURN NEXT;
    RETURN;
  END IF;

  -- The canonical lock order starts here: envelope (above), then signer. With the signers held, the envelopes on which someone has signed are set aside (kept, whatever their status), and
  -- the rest of the chain is locked for the others only.
  PERFORM 1 FROM ludy_sign.signer s WHERE s.org_id = p_org_id AND s.envelope_id = ANY (v_candidate_ids) ORDER BY s.id FOR UPDATE;
  v_unsigned_ids := ARRAY(
    SELECT c.id
    FROM pg_catalog.unnest(v_candidate_ids) AS c(id)
    WHERE NOT EXISTS (
      SELECT 1 FROM ludy_sign.signer s
      WHERE s.org_id = p_org_id AND s.envelope_id = c.id AND s.status = 'signed'
    )
    ORDER BY c.id
  );
  IF pg_catalog.array_length(v_unsigned_ids, 1) IS NULL THEN
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT COALESCE(pg_catalog.array_agg(s.id ORDER BY s.id), '{}'::uuid[]) INTO v_signer_ids
  FROM ludy_sign.signer s WHERE s.org_id = p_org_id AND s.envelope_id = ANY (v_unsigned_ids);
  SELECT pg_catalog.count(*)::integer INTO v_voided
  FROM ludy_sign.envelope e
  WHERE e.org_id = p_org_id AND e.id = ANY (v_unsigned_ids) AND e.status IN ('draft', 'sent', 'in_progress');

  PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', p_org_id::text, true);
  BEGIN
      -- Canonical lock order: envelope -> signer -> signing_token -> field -> signing_otp -> remaining children.
      PERFORM 1 FROM ludy_sign.signing_token t WHERE t.org_id = p_org_id AND t.envelope_id = ANY (v_unsigned_ids) ORDER BY t.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.field f WHERE f.org_id = p_org_id AND f.envelope_id = ANY (v_unsigned_ids) ORDER BY f.id FOR UPDATE;
      PERFORM 1
      FROM ludy_sign.signing_otp o
      JOIN ludy_sign.signer s ON s.org_id = o.org_id AND s.id = o.signer_id
      WHERE o.org_id = p_org_id AND s.envelope_id = ANY (v_unsigned_ids)
      ORDER BY o.id
      FOR UPDATE OF o;
      PERFORM 1 FROM ludy_sign.ai_analysis a WHERE a.org_id = p_org_id AND a.envelope_id = ANY (v_unsigned_ids) ORDER BY a.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.playbook_check p WHERE p.org_id = p_org_id AND p.envelope_id = ANY (v_unsigned_ids) ORDER BY p.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.kyc_check k WHERE k.org_id = p_org_id AND k.envelope_id = ANY (v_unsigned_ids) ORDER BY k.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.ca_signing_request c WHERE c.org_id = p_org_id AND c.envelope_id = ANY (v_unsigned_ids) ORDER BY c.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_obligation eo WHERE eo.org_id = p_org_id AND eo.envelope_id = ANY (v_unsigned_ids) ORDER BY eo.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_page_text pt WHERE pt.org_id = p_org_id AND pt.envelope_id = ANY (v_unsigned_ids) ORDER BY pt.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_document ed WHERE ed.org_id = p_org_id AND ed.envelope_id = ANY (v_unsigned_ids) ORDER BY ed.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.envelope_deposit ed WHERE ed.org_id = p_org_id AND ed.envelope_id = ANY (v_unsigned_ids) ORDER BY ed.id FOR UPDATE;

      FOR v_env IN
        SELECT e.id, e.status, e.source_sha256
        FROM ludy_sign.envelope e
        WHERE e.org_id = p_org_id
          AND e.id = ANY (v_unsigned_ids)
          AND e.status IN ('draft', 'sent', 'in_progress')
        ORDER BY e.id
      LOOP
        SELECT COALESCE(se.seq, 0) + 1, se.event_hash
        INTO v_next_seq, v_prev_hash
        FROM ludy_sign.signing_event se
        WHERE se.org_id = p_org_id
          AND se.envelope_id = v_env.id
        ORDER BY se.seq DESC
        LIMIT 1;
        IF NOT FOUND THEN
          v_next_seq := 1;
          v_prev_hash := NULL;
        END IF;

        v_prev_json := CASE WHEN v_prev_hash IS NULL THEN 'null' ELSE '"' || v_prev_hash || '"' END;
        v_canonical :=
          '{"actorId":null,"actorLabel":"system:meetings_cleanup","actorType":"system"'
          || ',"documentSha256":"' || v_env.source_sha256 || '"'
          || ',"envelopeId":"' || v_env.id::text || '"'
          || ',"eventType":"envelope_voided"'
          || ',"ipHash":null'
          || ',"occurredAt":"' || v_occurred_iso || '"'
          || ',"orgId":"' || p_org_id::text || '"'
          || ',"payloadJson":{"reason":"personal_data_erased"}'
          || ',"prevEventHash":' || v_prev_json
          || ',"seq":' || v_next_seq::text
          || ',"signerId":null,"userAgent":null}';
        v_event_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_canonical, 'UTF8')), 'hex');

        INSERT INTO ludy_sign.signing_event (
          org_id, envelope_id, signer_id, host_user_id, seq, event_type,
          actor_type, actor_id, actor_label, document_sha256,
          prev_event_hash, event_hash, payload_json, ip_hash, user_agent, occurred_at
        )
        VALUES (
          p_org_id, v_env.id, NULL, NULL, v_next_seq, 'envelope_voided',
          'system', NULL, 'system:meetings_cleanup', v_env.source_sha256,
          v_prev_hash, v_event_hash, '{"reason":"personal_data_erased"}'::jsonb, NULL, NULL, v_now
        );
      END LOOP;

      DELETE FROM ludy_sign.signing_otp o
      USING ludy_sign.signer s
      WHERE o.org_id = p_org_id
        AND s.org_id = o.org_id
        AND s.id = o.signer_id
        AND s.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.signing_token t
      WHERE t.org_id = p_org_id
        AND t.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.kyc_check k
      WHERE k.org_id = p_org_id
        AND k.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.ca_signing_request c
      WHERE c.org_id = p_org_id
        AND c.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.playbook_check p
      WHERE p.org_id = p_org_id
        AND p.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.ai_analysis a
      WHERE a.org_id = p_org_id
        AND a.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.envelope_obligation eo
      WHERE eo.org_id = p_org_id
        AND eo.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.envelope_deposit ed
      WHERE ed.org_id = p_org_id
        AND ed.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.field f
      WHERE f.org_id = p_org_id
        AND f.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.envelope_page_text pt
      WHERE pt.org_id = p_org_id
        AND pt.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.envelope_document ed
      WHERE ed.org_id = p_org_id
        AND ed.envelope_id = ANY (v_unsigned_ids);

      DELETE FROM ludy_sign.signer s
      WHERE s.org_id = p_org_id
        AND s.envelope_id = ANY (v_unsigned_ids);

      UPDATE ludy_sign.envelope e
      SET status = CASE WHEN e.status IN ('draft', 'sent', 'in_progress') THEN 'voided' ELSE e.status END,
          voided_at = CASE WHEN e.status IN ('draft', 'sent', 'in_progress') THEN COALESCE(e.voided_at, v_now) ELSE e.voided_at END,
          void_reason = CASE WHEN e.status IN ('draft', 'sent', 'in_progress') THEN 'meeting_deleted' ELSE NULL END,
          title = '[Erased meeting minutes]',
          subject = NULL,
          message = NULL,
          inspect_error = NULL,
          detected_tags_json = NULL,
          share_summary_with_signers = false,
          shared_summary_json = NULL,
          version = e.version + 1,
          updated_at = v_now
      WHERE e.org_id = p_org_id
        AND e.id = ANY (v_unsigned_ids)
        AND e.status <> 'completed';
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', '', true);
    RAISE;
  END;

  PERFORM pg_catalog.set_config('ludy.sign_meeting_cleanup', '', true);
  voided := v_voided;
  envelope_ids := v_unsigned_ids;
  signer_ids := v_signer_ids;
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION ludy_sign.void_meeting_minutes_unsigned(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.void_meeting_minutes_unsigned(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
