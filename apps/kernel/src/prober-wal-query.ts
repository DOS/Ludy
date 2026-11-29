// SPDX-License-Identifier: AGPL-3.0-only
// Shared SQL queries for the prober's WAL archiving check (#2120, #2156).
// Kept dependency-free so tools/backup/wal-drill.mjs can run the exact same statements as ludy_prober under plain Node.

export const WAL_ARCHIVE_MODE_SQL = `SELECT pg_catalog.current_setting('archive_mode') AS mode`;

export const WAL_ARCHIVE_QUERY_SQL = `SELECT a.last_archived_wal,
                  CASE WHEN pg_catalog.pg_is_in_recovery() THEN NULL ELSE pg_catalog.pg_walfile_name(pg_catalog.pg_current_wal_lsn()) END AS current_wal,
                  extract(epoch FROM pg_catalog.now() - coalesce(a.last_archived_time, a.stats_reset, pg_catalog.pg_postmaster_start_time()))::float8 AS since_archived_seconds,
                  (a.last_failed_time IS NOT NULL AND (a.last_archived_time IS NULL OR a.last_failed_time > a.last_archived_time)) AS failing,
                  pg_catalog.pg_size_bytes(pg_catalog.current_setting('wal_segment_size'))::float8 AS segment_bytes
           FROM pg_catalog.pg_stat_archiver a`;
