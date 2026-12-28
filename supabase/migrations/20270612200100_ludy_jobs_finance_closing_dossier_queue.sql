-- SPDX-License-Identifier: AGPL-3.0-only
-- Dedicated interactive queue for worker-side Closing Dossier PDF rendering (#13539):
-- keeps PDF downloads off background queues (like yearArchive) and dead-letters terminal failures.
SELECT ludy_jobs.create_queue('finance-closing-dossier-pdf', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
