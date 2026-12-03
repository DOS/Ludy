-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign (issue #6129, item 3, the interim hardening after #6110 and #6120): ludy_sign.can_read_sign_file refuses the files of a minutes envelope that was erased. Idempotent; applied files stay untouched.
--
-- The cleanup that runs when a meeting is deleted, and the voiding the personal-data erasure of #6120 does the same way, erase an unsigned minutes envelope (title '[Erased meeting minutes]', the sign envelope
-- guard knows that value) but cannot remove its files: envelope_source_file_fk is ON DELETE RESTRICT, ENVELOPE_IMMUTABLE blocks clearing source_file_id, and the sign module has no purge queue (the erase path
-- for the files is the eSign PO's design decision, #6129 items 1 and 2). Until then the original PDF stayed readable by every member who could read the envelope before, and by the member who uploaded it (the
-- last branch of the function). The function is restated from 20270405220000 with one more early refusal: for a non-system caller, a file that is the source, sealed or certificate file of an erased minutes
-- envelope and is used by no live envelope (nor by a document of one) and by no template (nor by a document of one) reads as false. Completed (signed) minutes envelopes keep their title and are not touched. The signature, owner, STABLE, SECURITY DEFINER,
-- search_path and privileges are those of the original (CREATE OR REPLACE keeps them); the rest of the body is copied verbatim.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_sign.can_read_sign_file(p_file_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
BEGIN
  IF v_org IS NULL OR v_actor IS NULL OR p_file_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor = 'system' THEN
    RETURN true;
  END IF;
  IF v_actor <> 'user' OR v_user IS NULL THEN
    RETURN false;
  END IF;

  SELECT m.role INTO v_role
  FROM ludy_kernel.tenant_member m
  WHERE m.org_id = v_org AND m.user_id = v_user;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- The files of a minutes envelope that was erased (its meeting was deleted or an erasure voided it: title '[Erased meeting minutes]' on an envelope that is voided, expired or declined and was never sealed, as the guarded cleanup leaves it; a draft a member merely titled so does not count) are not readable by any member, the one who
  -- uploaded the file included (#6129). The erase cannot remove the files yet (envelope_source_file_fk is RESTRICT and the sign module has no purge queue), so reading them is refused instead. A file that a live
  -- envelope, a document of a live envelope, or a template (or one of its documents) still uses stays readable through that one (a source file may be shared by envelopes and templates). The system actor returned true above, so a purge job still reaches them.
  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope x
    WHERE x.org_id = v_org
      AND x.source_kind = 'meeting_minutes'
      AND x.title = '[Erased meeting minutes]'
      AND x.status IN ('voided', 'expired', 'declined')
      AND x.sealed_file_id IS NULL
      AND (x.source_file_id = p_file_id OR x.sealed_file_id = p_file_id OR x.certificate_file_id = p_file_id)
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope l
    WHERE l.org_id = v_org
      AND NOT (l.source_kind = 'meeting_minutes' AND l.title = '[Erased meeting minutes]' AND l.status IN ('voided', 'expired', 'declined') AND l.sealed_file_id IS NULL)
      AND (l.source_file_id = p_file_id OR l.sealed_file_id = p_file_id OR l.certificate_file_id = p_file_id)
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope_document ld
    JOIN ludy_sign.envelope le ON le.org_id = ld.org_id AND le.id = ld.envelope_id
    WHERE ld.org_id = v_org
      AND ld.file_id = p_file_id
      AND NOT (le.source_kind = 'meeting_minutes' AND le.title = '[Erased meeting minutes]' AND le.status IN ('voided', 'expired', 'declined') AND le.sealed_file_id IS NULL)
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.template tp
    WHERE tp.org_id = v_org
      AND (tp.source_file_id = p_file_id OR tp.source_docx_file_id = p_file_id)
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.template_document td
    WHERE td.org_id = v_org
      AND (td.file_id = p_file_id OR td.source_docx_file_id = p_file_id)
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_kernel.file f
    WHERE f.org_id = v_org
      AND f.id = p_file_id
      AND f.source = 'sign_attachment'
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.field fld
    WHERE fld.org_id = v_org
      AND fld.attachment_file_id = p_file_id
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_org
      AND ed.signer_proof_file_id = p_file_id
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.sealed_file_id = p_file_id
        OR e.certificate_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.ca_signing_request r
          WHERE r.org_id = e.org_id
            AND r.envelope_id = e.id
            AND r.pades_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.field fld
          WHERE fld.org_id = e.org_id
            AND fld.envelope_id = e.id
            AND fld.attachment_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_deposit ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND (ed.snapshot_vietqr_file_id = p_file_id OR ed.signer_proof_file_id = p_file_id)
        )
      )
      AND (
        (e.source_kind = 'hr_contract' AND v_role NOT IN ('owner', 'admin') AND e.created_by <> v_user)
        OR (
          e.source_kind = 'meeting_minutes'
          AND NOT ludy_sign.can_access_meeting_minutes_envelope_row(
            v_org,
            e.source_id,
            e.created_by,
            e.status,
            e.retained_org_visible,
            e.retained_reader_ids
          )
        )
      )
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.sealed_file_id = p_file_id
        OR e.certificate_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.ca_signing_request r
          WHERE r.org_id = e.org_id
            AND r.envelope_id = e.id
            AND r.pades_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.field fld
          WHERE fld.org_id = e.org_id
            AND fld.envelope_id = e.id
            AND fld.attachment_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_deposit ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
            AND (ed.snapshot_vietqr_file_id = p_file_id OR ed.signer_proof_file_id = p_file_id)
        )
      )
  ) THEN
    RETURN true;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND e.source_kind IN ('hr_contract', 'meeting_minutes')
      AND (
        e.source_file_id = p_file_id
        OR e.sealed_file_id = p_file_id
        OR e.certificate_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.ca_signing_request r
          WHERE r.org_id = e.org_id
            AND r.envelope_id = e.id
            AND r.pades_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.field fld
          WHERE fld.org_id = e.org_id
            AND fld.envelope_id = e.id
            AND fld.attachment_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
      AND (
        (e.source_kind = 'hr_contract' AND v_role NOT IN ('owner', 'admin') AND e.created_by <> v_user)
        OR (
          e.source_kind = 'meeting_minutes'
          AND NOT ludy_sign.can_access_meeting_minutes_envelope_row(
            v_org,
            e.source_id,
            e.created_by,
            e.status,
            e.retained_org_visible,
            e.retained_reader_ids
          )
        )
      )
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM ludy_sign.template t
      WHERE t.org_id = v_org
        AND (t.source_file_id = p_file_id OR t.source_docx_file_id = p_file_id)
    ) AND NOT EXISTS (
      SELECT 1 FROM ludy_sign.template_document td
      WHERE td.org_id = v_org
        AND (td.file_id = p_file_id OR td.source_docx_file_id = p_file_id)
    ) THEN
      RETURN false;
    END IF;
  END IF;

  IF v_role IN ('owner', 'admin', 'member')
     AND EXISTS (
       SELECT 1 FROM ludy_sign.deposit_profile dp
       WHERE dp.org_id = v_org
         AND dp.vietqr_file_id = p_file_id
     )
     AND NOT EXISTS (
       SELECT 1 FROM ludy_sign.envelope e
       WHERE e.org_id = v_org
         AND e.source_kind IN ('hr_contract', 'meeting_minutes')
         AND (
           e.source_file_id = p_file_id
           OR e.sealed_file_id = p_file_id
           OR e.certificate_file_id = p_file_id
           OR EXISTS (
             SELECT 1 FROM ludy_sign.envelope_document ed
             WHERE ed.org_id = e.org_id
               AND ed.envelope_id = e.id
               AND ed.file_id = p_file_id
           )
         )
     ) THEN
    RETURN true;
  END IF;

  IF (
    EXISTS (
      SELECT 1 FROM ludy_sign.template t
      WHERE t.org_id = v_org
        AND (t.source_file_id = p_file_id OR t.source_docx_file_id = p_file_id)
    )
    OR EXISTS (
      SELECT 1 FROM ludy_sign.template_document td
      WHERE td.org_id = v_org
        AND (td.file_id = p_file_id OR td.source_docx_file_id = p_file_id)
    )
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.source_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
      AND e.source_kind IN ('hr_contract', 'meeting_minutes')
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.template t2
        WHERE t2.org_id = v_org
          AND t2.source_file_id = p_file_id
          AND t2.created_at <= e.created_at
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.template_document td2
        JOIN ludy_sign.template t2
          ON t2.org_id = td2.org_id
         AND t2.id = td2.template_id
        WHERE td2.org_id = v_org
          AND td2.file_id = p_file_id
          AND t2.created_at <= e.created_at
      )
  ) THEN
    RETURN true;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.source_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
      AND (
        (e.source_kind = 'hr_contract' AND v_role NOT IN ('owner', 'admin') AND e.created_by <> v_user)
        OR (
          e.source_kind = 'meeting_minutes'
          AND NOT ludy_sign.can_access_meeting_minutes_envelope_row(
            v_org,
            e.source_id,
            e.created_by,
            e.status,
            e.retained_org_visible,
            e.retained_reader_ids
          )
        )
      )
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.source_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
  ) THEN
    RETURN true;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM ludy_kernel.file f
    WHERE f.org_id = v_org
      AND f.id = p_file_id
      AND (
        (f.source IN ('sign_document', 'sign_template_docx') AND f.created_by = v_user)
        OR (f.source = 'sign_deposit_qr' AND f.created_by = v_user AND v_role IN ('owner', 'admin'))
      )
  );
END $$;
