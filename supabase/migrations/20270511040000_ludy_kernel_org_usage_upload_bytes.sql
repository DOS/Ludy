-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel: the per-org daily cap on the bytes members upload (issue #7253, plan section 4.12 "upload MB"). Idempotent.
--
-- ludy_kernel.org_usage counts what an org used in a sliding 24 hours (#675). Its metric set takes one more value,
-- `upload_bytes`, written by kernel.file.upload.admit before an upload path stores a blob. The set is replaced in place and
-- validated afterwards (one transaction: the lock is held through the scan of one small row per usage event, which a 2 second lock timeout bounds on the way in). The deferral table keeps its own set: nothing is deferred
-- for this metric, an upload over the cap is refused.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.org_usage DROP CONSTRAINT IF EXISTS org_usage_metric_check;
ALTER TABLE ludy_kernel.org_usage ADD CONSTRAINT org_usage_metric_check
  CHECK (metric IN ('inbound_emails', 'attachment_bytes', 'extraction_pages', 'ai_cost', 'conversation_emails', 'upload_bytes')) NOT VALID;
ALTER TABLE ludy_kernel.org_usage VALIDATE CONSTRAINT org_usage_metric_check;
