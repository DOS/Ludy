// SPDX-License-Identifier: AGPL-3.0-only
import { bigqueryCommands } from './bigquery.ts';
import { overviewCommands } from './overview.ts';
import { sourceCommands } from './sources.ts';

export * from './bigquery-sql.ts';
export * from './bigquery.ts';
export * from './overview.ts';
export * from './sources.ts';
export { analyticsManifest } from './manifest.ts';

export const analyticsCommands = [...sourceCommands, ...overviewCommands, ...bigqueryCommands];
export const analyticsQueries = [] as const;
