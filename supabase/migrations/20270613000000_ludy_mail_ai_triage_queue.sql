-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Mail Slice 4b (#13559, Step 0 #13567, Refs #13355, ADR-0071):
-- 1. Register pg-boss queue mail-ai-triage for background Vy AI email triage.
-- 2. Register ('mail.triage_and_extract', 'mail', 'ADR-0071', false, true) in ludy_kernel.member_vy_system_feature.

-- migration-lint: cross-module #13559 register pg-boss queue mail-ai-triage for Ludy Mail AI triage worker
SELECT ludy_jobs.create_queue('mail-ai-triage', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);

-- migration-lint: cross-module #13559 register mail.triage_and_extract in ludy_kernel.member_vy_system_feature (Step 0 #13567)
INSERT INTO ludy_kernel.member_vy_system_feature (feature, module, adr, allow_user_start, counts_only)
VALUES ('mail.triage_and_extract', 'mail', 'ADR-0071', false, true)
ON CONFLICT (feature) DO NOTHING;
