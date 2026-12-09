-- SPDX-License-Identifier: AGPL-3.0-only
-- Automatic Boost per-org sweep queue (#6832): one stately job per org,
-- dispatched by the hourly ads sweep so a slow org never delays the rest.
SELECT ludy_jobs.create_queue('ads-autoboost', '{"policy":"stately","deadLetter":"kernel-job.dlq"}'::jsonb);
