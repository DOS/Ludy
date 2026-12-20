-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 36D (#10564): Composite indexes for hottest eSign envelope and signer read paths.

CREATE INDEX IF NOT EXISTS envelope_org_created_desc_idx
  ON ludy_sign.envelope (org_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS envelope_org_status_created_desc_idx
  ON ludy_sign.envelope (org_id, status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS envelope_org_sent_desc_idx
  ON ludy_sign.envelope (org_id, sent_at DESC, id DESC)
  WHERE sent_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS signer_org_created_desc_idx
  ON ludy_sign.signer (org_id, created_at DESC, id DESC);
