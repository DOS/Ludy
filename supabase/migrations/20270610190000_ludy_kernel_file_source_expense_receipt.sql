-- SPDX-License-Identifier: AGPL-3.0-only
-- Dedicated file source and staged upload purpose 'expense_receipt' for standalone TK 141 expense-claim receipts (#13193; Refs #13186).
-- Stored on ludy_kernel.file without Finance extraction (never emits kernel.file.ingested, never appears in the Inbox)
-- while allowing reuse of existing upload/email invoice files and preserving agreement/eSign isolation.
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
      'expense_receipt'
    )
  );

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
      'expense_receipt'
    )
  );
