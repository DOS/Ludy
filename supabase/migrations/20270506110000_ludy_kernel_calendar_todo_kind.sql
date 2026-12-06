-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 14A Slice 2 (#6751, ADR-0067): adds 'todo' kind to ludy_kernel.calendar_event for personal to-do timeblocking
-- while enforcing title IS NULL on kind = 'todo' so personal to-do titles never leak through org-wide calendar RLS.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'calendar_event_kind_v3' AND conrelid = 'ludy_kernel.calendar_event'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.calendar_event DROP CONSTRAINT IF EXISTS calendar_event_kind_v2;
    ALTER TABLE ludy_kernel.calendar_event DROP CONSTRAINT IF EXISTS calendar_event_kind_check;
    ALTER TABLE ludy_kernel.calendar_event ADD CONSTRAINT calendar_event_kind_v3
      CHECK (kind IN ('manual', 'time_off', 'booking', 'google', 'microsoft', 'caldav', 'todo'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'calendar_event_todo_no_title' AND conrelid = 'ludy_kernel.calendar_event'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.calendar_event ADD CONSTRAINT calendar_event_todo_no_title
      CHECK (kind <> 'todo' OR title IS NULL);
  END IF;
END $$;
