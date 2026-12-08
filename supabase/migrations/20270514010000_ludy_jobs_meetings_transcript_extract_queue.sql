-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker-side crove-extract read of a .docx transcript a member uploaded (Meetings #7688, gate T12): one standard job per upload,
-- dead-lettered like every other queue. The queue name starts with its module (meetings), so ludy_kernel.health() counts its job age only where Meetings runs.
SELECT ludy_jobs.create_queue('meetings-transcript-extract', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
