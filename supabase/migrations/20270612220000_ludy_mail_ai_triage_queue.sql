-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Mail Slice 4b (#13559, Refs #13355, ADR-0071):
-- Register pg-boss queue mail-ai-triage for background Vy AI email triage.

-- migration-lint: cross-module #13559 register pg-boss queue mail-ai-triage for Ludy Mail AI triage worker
SELECT ludy_jobs.create_queue('mail-ai-triage', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
