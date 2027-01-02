-- SPDX-License-Identifier: AGPL-3.0-only
-- Dedicated staged upload purpose 'hr_self_document' for employee self-service HR document vault uploads (#14515 Option B).
-- Keeps 'hr_evidence' strictly owner/admin-only while allowing active linked employees to upload vault files
-- stored with source = 'hr_evidence' (zero Finance extraction, excluded from Inbox recent files, covered by HR/self ACL
-- and PDPL erasure tombstones).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.file_upload DROP CONSTRAINT IF EXISTS file_upload_purpose_check;
ALTER TABLE ludy_kernel.file_upload
  ADD CONSTRAINT file_upload_purpose_check CHECK (
    purpose IN (
      'document',
      'social',
      'import',
      'meeting_audio',
      'meeting_video',
      'sign_document',
      'agreement',
      'expense_receipt',
      'hr_evidence',
      'hr_self_document'
    )
  ) NOT VALID;
ALTER TABLE ludy_kernel.file_upload VALIDATE CONSTRAINT file_upload_purpose_check;
