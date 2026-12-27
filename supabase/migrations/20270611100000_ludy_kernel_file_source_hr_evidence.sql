-- SPDX-License-Identifier: AGPL-3.0-only
-- Dedicated file source and staged upload purpose 'hr_evidence' for HR certificate, training, and skill evidence (#13235; Refs #13212).
-- Stored on ludy_kernel.file without Finance extraction (never emits kernel.file.ingested, never appears in the Inbox),
-- kept isolated from 'agreement', eSign artifacts, imports, social media, expense receipts, and accounting documents,
-- and gated on read via HR/self-scoped ACL in packages/kernel/src/queries.ts.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.file DROP CONSTRAINT IF EXISTS file_source_check;
ALTER TABLE ludy_kernel.file
  ADD CONSTRAINT file_source_check CHECK (
    source IN (
      'upload',
      'email',
      'social',
      'import',
      'meeting_audio',
      'meeting_video',
      'sign_document',
      'sign_sealed',
      'sign_certificate',
      'sign_attachment',
      'sign_deposit_qr',
      'sign_template_docx',
      'agreement',
      'expense_receipt',
      'hr_evidence'
    )
  ) NOT VALID;
ALTER TABLE ludy_kernel.file VALIDATE CONSTRAINT file_source_check;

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
      'hr_evidence'
    )
  ) NOT VALID;
ALTER TABLE ludy_kernel.file_upload VALIDATE CONSTRAINT file_upload_purpose_check;
