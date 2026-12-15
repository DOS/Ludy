// SPDX-License-Identifier: AGPL-3.0-only
import { overviewCommands } from './overview.ts';
import { sourceCommands } from './sources.ts';

export * from './overview.ts';
export * from './sources.ts';
export { analyticsManifest } from './manifest.ts';

export const analyticsCommands = [...sourceCommands, ...overviewCommands];
export const analyticsQueries = [] as const;
