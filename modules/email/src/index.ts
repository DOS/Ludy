// SPDX-License-Identifier: AGPL-3.0-only
import { messageQueries } from './messages.ts';
import { senderCommands, senderQueries } from './senders.ts';
import { templateCommands, templateQueries } from './templates.ts';

export * from './check.ts';
export * from './dkim.ts';
export * from './dkim-reseal.ts';
export * from './domain.ts';
export * from './domain/index.ts';
export * from './messages.ts';
export * from './senders.ts';
export * from './settings.ts';
export * from './templates.ts';

export const emailCommands = [...senderCommands, ...templateCommands];
export const emailQueries = [...senderQueries, ...templateQueries, ...messageQueries];
export { emailManifest } from './manifest.ts';
