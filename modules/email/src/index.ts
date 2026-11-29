// SPDX-License-Identifier: AGPL-3.0-only
import { senderCommands, senderQueries } from './senders.ts';

export * from './check.ts';
export * from './dkim.ts';
export * from './dkim-reseal.ts';
export * from './domain.ts';
export * from './senders.ts';
export * from './settings.ts';

export const emailCommands = [...senderCommands];
export const emailQueries = [...senderQueries];
export { emailManifest } from './manifest.ts';
