-- SPDX-License-Identifier: AGPL-3.0-only
-- Dedicated opt-in BYO CSC Cloud HSM PDF sealing queue (#11801, #11286):
-- exclusive policy so outbox replays and delegation coalesce per envelope,
-- dead-lettered like every other queue.
SELECT ludy_jobs.create_queue('sign-pdf-seal-csc', '{"policy":"exclusive","deadLetter":"kernel-job.dlq"}'::jsonb);
