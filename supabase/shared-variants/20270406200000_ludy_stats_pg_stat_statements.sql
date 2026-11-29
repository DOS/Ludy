-- SPDX-License-Identifier: AGPL-3.0-only
-- Shared-database variant of 20270406200000_ludy_stats_pg_stat_statements.sql (#2181, #2284):
-- pg_stat_statements and its schema/PUBLIC privileges belong to the shared host database, not Ludy.
SELECT 1;
