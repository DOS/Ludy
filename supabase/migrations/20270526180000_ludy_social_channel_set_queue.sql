-- SPDX-License-Identifier: AGPL-3.0-only
-- A shared posting queue on a channel set (#9256): one time zone and weekly slots for a brand's channels, which every
-- member channel without slots of its own follows. Idempotent; applied files stay untouched.
--
-- ludy_social.channel_set.queue_time_zone  the set's queue time zone; NULL: the set has no shared queue.
-- ludy_social.channel_set.queue_slots      its weekly slots, a JSON array of {weekday (1 Monday ... 7 Sunday), minute of
--                                          the local day}, at most 100 (the per-channel limit).
-- ludy_social.queue.inherit_set_id         the set whose shared queue this channel's queue follows; NULL: the channel's
--                                          own slots. An id, not a foreign key, as channel_set.connection_ids: a set
--                                          removed later leaves the queue with the slots it had, read as its own.
--
-- The follow is kept by the commands: setting a set's queue writes its slots into every following member's own queue
-- (social.queue.set's placement of queued posts included), so the composer's next-slot resolver, the open-slot reads
-- and the low-queue check keep reading one queue per channel.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_social.channel_set ADD COLUMN IF NOT EXISTS queue_time_zone text
  CONSTRAINT channel_set_queue_time_zone_check CHECK (queue_time_zone IS NULL OR pg_catalog.length(queue_time_zone) BETWEEN 1 AND 64);
ALTER TABLE ludy_social.channel_set ADD COLUMN IF NOT EXISTS queue_slots jsonb NOT NULL DEFAULT '[]'::jsonb
  CONSTRAINT channel_set_queue_slots_check CHECK (pg_catalog.jsonb_typeof(queue_slots) = 'array' AND pg_catalog.jsonb_array_length(queue_slots) <= 100);
ALTER TABLE ludy_social.queue ADD COLUMN IF NOT EXISTS inherit_set_id uuid;
