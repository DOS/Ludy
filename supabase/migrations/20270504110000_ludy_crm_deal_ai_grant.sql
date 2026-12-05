-- SPDX-License-Identifier: AGPL-3.0-only
-- The MCP grant that opened a deal (issue #6624, epic #3857; owner decision 2026-12-05): `ludy_crm.deal.ai_grant_id` is written by the database, never by a command or a statement: the next migration's trigger
-- stamps the sealed grant's id on a deal that the engage write context inserts, so an app may later edit only a deal its own grant opened (a second AI app of the same person cannot edit the first app's deals).
-- NULL for every other deal (a person's, the system's, and the AI deals made before this column), which are therefore not editable over MCP. No foreign key: the deal outlives a revoked grant, and a grant that
-- is purged leaves the id as a dead reference that matches nothing. The column is in no tenant role's UPDATE grant (the deal's UPDATE is column-level), and the trigger of the next migration overwrites what an insert names.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.deal ADD COLUMN IF NOT EXISTS ai_grant_id uuid;
