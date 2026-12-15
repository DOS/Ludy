-- SPDX-License-Identifier: AGPL-3.0-only
-- Analytics V1 Wave 1 Slice 1 (issue #9060, plan docs/plan/analytics-v1.md section 4.2, decisions D-1 to D-4):
-- core tenant-scoped schema and tables for the per-org toggleable Analytics app (ludy_analytics).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE SCHEMA IF NOT EXISTS ludy_analytics;
GRANT USAGE ON SCHEMA ludy_analytics TO ludy_tenant, ludy_worker;

-- Configured analytics data sources across Layer 1 (rollup), Layer 2 (live_query), and fallback (webhook/csv).
CREATE TABLE IF NOT EXISTS ludy_analytics.data_source (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  kind text NOT NULL CHECK (kind IN ('ludy_internal', 'ga4', 'appsflyer', 'unity_analytics', 'ads', 'app_store', 'google_play', 'bigquery', 'postgres', 'clickhouse', 'webhook', 'csv')),
  layer text NOT NULL CHECK (layer IN ('rollup', 'live_query', 'fallback')),
  name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'error', 'disconnected')),
  refresh_cadence text NOT NULL DEFAULT 'daily' CHECK (refresh_cadence IN ('daily', 'hourly')),
  credential_id uuid,
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_synced_at timestamptz,
  last_error text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id)
);
CREATE INDEX IF NOT EXISTS data_source_org_kind_idx ON ludy_analytics.data_source (org_id, kind);
SELECT ludy_kernel.apply_tenant_rls('ludy_analytics.data_source');

-- Layer 1 + fallback daily summary rollup store (never raw clickstream logs).
CREATE TABLE IF NOT EXISTS ludy_analytics.metric_daily (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  source_id uuid NOT NULL,
  metric_date date NOT NULL,
  metric_key text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(metric_key)) BETWEEN 1 AND 120),
  dimension_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  dimension_hash text NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(dimension_hash) <= 128),
  value_numeric numeric(20, 6) NOT NULL,
  currency_code text NOT NULL DEFAULT 'VND' CHECK (currency_code ~ '^[A-Z]{3}$'),
  sample_count bigint NOT NULL DEFAULT 0 CHECK (sample_count >= 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT metric_daily_source_fk FOREIGN KEY (org_id, source_id) REFERENCES ludy_analytics.data_source (org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS metric_daily_org_source_date_key_dim_uq
  ON ludy_analytics.metric_daily (org_id, source_id, metric_date, metric_key, dimension_hash);
CREATE INDEX IF NOT EXISTS metric_daily_org_source_idx
  ON ludy_analytics.metric_daily (org_id, source_id);
SELECT ludy_kernel.apply_tenant_rls('ludy_analytics.metric_daily');

-- Pre-aggregated cohort retention table for instant D1/D7/D30 charts.
CREATE TABLE IF NOT EXISTS ludy_analytics.cohort_retention_daily (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  source_id uuid NOT NULL,
  cohort_date date NOT NULL,
  day_offset integer NOT NULL CHECK (day_offset >= 0 AND day_offset <= 3650),
  cohort_size integer NOT NULL CHECK (cohort_size >= 0),
  retained_count integer NOT NULL CHECK (retained_count >= 0 AND retained_count <= cohort_size),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT cohort_retention_daily_source_fk FOREIGN KEY (org_id, source_id) REFERENCES ludy_analytics.data_source (org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS cohort_retention_daily_org_source_cohort_day_uq
  ON ludy_analytics.cohort_retention_daily (org_id, source_id, cohort_date, day_offset);
CREATE INDEX IF NOT EXISTS cohort_retention_daily_org_source_idx
  ON ludy_analytics.cohort_retention_daily (org_id, source_id);
SELECT ludy_kernel.apply_tenant_rls('ludy_analytics.cohort_retention_daily');

-- Saved read-only charts and parameterized Layer 1 / Layer 2 views.
CREATE TABLE IF NOT EXISTS ludy_analytics.saved_view (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  source_id uuid,
  name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 160),
  query_spec_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  chart_type text NOT NULL DEFAULT 'line' CHECK (chart_type IN ('line', 'bar', 'area', 'funnel', 'cohort', 'kpi', 'table')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT saved_view_source_fk FOREIGN KEY (org_id, source_id) REFERENCES ludy_analytics.data_source (org_id, id) ON DELETE SET NULL (source_id)
);
CREATE INDEX IF NOT EXISTS saved_view_org_source_idx
  ON ludy_analytics.saved_view (org_id, source_id) WHERE source_id IS NOT NULL;
SELECT ludy_kernel.apply_tenant_rls('ludy_analytics.saved_view');

-- Per-org daily Layer 2 live-query scan-byte guard (owner decision D-3 defaults: 1 GiB/query, 10 GiB/day).
CREATE TABLE IF NOT EXISTS ludy_analytics.query_usage_daily (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  connection_id uuid NOT NULL,
  usage_date date NOT NULL,
  query_count integer NOT NULL DEFAULT 0 CHECK (query_count >= 0),
  bytes_billed bigint NOT NULL DEFAULT 0 CHECK (bytes_billed >= 0),
  max_bytes_per_query bigint NOT NULL DEFAULT 1073741824 CHECK (max_bytes_per_query > 0),
  max_bytes_per_day bigint NOT NULL DEFAULT 10737418240 CHECK (max_bytes_per_day > 0),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT query_usage_daily_connection_fk FOREIGN KEY (org_id, connection_id) REFERENCES ludy_analytics.data_source (org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS query_usage_daily_org_conn_date_uq
  ON ludy_analytics.query_usage_daily (org_id, connection_id, usage_date);
CREATE INDEX IF NOT EXISTS query_usage_daily_org_conn_idx
  ON ludy_analytics.query_usage_daily (org_id, connection_id);
SELECT ludy_kernel.apply_tenant_rls('ludy_analytics.query_usage_daily');

-- Deterministic anomaly alerts with optional AI coworker Ky Vietnamese explanation.
CREATE TABLE IF NOT EXISTS ludy_analytics.anomaly_alert (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  source_id uuid,
  metric_key text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(metric_key)) BETWEEN 1 AND 120),
  metric_date date NOT NULL,
  baseline_numeric numeric(20, 6) NOT NULL,
  actual_numeric numeric(20, 6) NOT NULL,
  delta_pct numeric(12, 4) NOT NULL,
  currency_code text NOT NULL DEFAULT 'VND' CHECK (currency_code ~ '^[A-Z]{3}$'),
  severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'critical')),
  ai_summary text,
  acknowledged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT anomaly_alert_source_fk FOREIGN KEY (org_id, source_id) REFERENCES ludy_analytics.data_source (org_id, id) ON DELETE SET NULL (source_id)
);
CREATE INDEX IF NOT EXISTS anomaly_alert_org_source_idx
  ON ludy_analytics.anomaly_alert (org_id, source_id) WHERE source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS anomaly_alert_org_date_idx
  ON ludy_analytics.anomaly_alert (org_id, metric_date DESC);
SELECT ludy_kernel.apply_tenant_rls('ludy_analytics.anomaly_alert');
