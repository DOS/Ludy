-- SPDX-License-Identifier: AGPL-3.0-only
-- Engage performance (#8203): add a full index on ludy_social.post (org_id, updated_at DESC, id DESC) so
-- social.post.list (both live and archived views) orders and cursor-pages via index without sorting.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS post_org_updated_idx
  ON ludy_social.post (org_id, updated_at DESC, id DESC);
