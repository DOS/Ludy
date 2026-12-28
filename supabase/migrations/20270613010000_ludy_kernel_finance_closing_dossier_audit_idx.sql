-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_event_finance_closing_dossier_job_idx ON ludy_kernel.audit_event (org_id, (detail ->> 'jobId'), id DESC) WHERE command IN ('finance.closing_dossier.request', 'finance.closing_dossier.complete') AND outcome = 'ok';
