-- SPDX-License-Identifier: AGPL-3.0-only
-- The MCP grant that made an AI draft (issue #6510, owner decision 2026-12-04, "Cho sửa, phạm vi hẹp"; the security review's line decision: the revision is "refused for another grant's draft", so a second
-- AI app of the same person cannot read or rewrite the first app's drafts). `ludy_social.post.ai_grant_id` is set by the database, never by a command: the next migration makes the insert branch of
-- `ludy_kernel.agent_write_guard` write the sealed grant's id into it when a Social draft grant inserts a post. Null for every other post (a person's, an app's own, and the AI drafts made before this column),
-- which are therefore not revisable over MCP. No foreign key: the draft outlives a revoked grant, and a grant that is purged leaves the id as a dead reference that matches nothing.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_social.post ADD COLUMN IF NOT EXISTS ai_grant_id uuid;
