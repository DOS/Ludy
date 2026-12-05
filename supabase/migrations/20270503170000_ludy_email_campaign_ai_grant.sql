-- SPDX-License-Identifier: AGPL-3.0-only
-- The MCP grant that made an AI campaign draft (issue #6590, owner decision 2026-12-05, "Cho làm, phạm vi hẹp"; the same shape as `ludy_social.post.ai_grant_id` of #6510): a second AI app of the same person must
-- not read or rewrite the first app's drafts. `ludy_email.campaign.ai_grant_id` is set by the database, never by a command: the next migration makes the insert branch of `ludy_kernel.agent_write_guard` write the
-- sealed grant's id into it when an Engage write grant inserts a campaign. Null for every other campaign (a person's, an app's own, and the AI drafts made before this column), which are therefore not revisable
-- over MCP. No foreign key: the draft outlives a revoked grant, and a grant that is purged leaves the id as a dead reference that matches nothing. Not in the tenant role's UPDATE grant, so no statement can change it.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_email.campaign ADD COLUMN IF NOT EXISTS ai_grant_id uuid;
