-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Partial index on conversation comment hide jobs in ludy_jobs.job_common (#2331 item 6) built concurrently
-- outside any transaction so stale-hide checks perform an indexed lookup for the current candidate page instead
-- of scanning or aggregating the whole queue. Built-in btree and pg_catalog operators only.
CREATE INDEX CONCURRENTLY IF NOT EXISTS job_common_conv_hide_idx
  ON ludy_jobs.job_common ((data->>'orgId'), (data->>'messageId'))
  WHERE name = 'kernel-conversation-reply' AND data->>'action' = 'hide';
