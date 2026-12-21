import type { CommandDef, QueryDef } from '@ludy/kernel-runtime';
import { attachmentCommands, attachmentQueries } from './attachments.ts';
import { commentCommands, commentQueries } from './comments.ts';
import { noteEmbedQueries } from './embeds.ts';
import { exportQueries } from './export.ts';
import { importCommands } from './imports.ts';
import { mcpNotesCommands } from './mcp.ts';
import { mcpNotesQueries } from './mcp-my-notes.ts';
import { notesMessengerBridgeCommands } from './messenger-bridge.ts';
import { notebookCommands, notebookQueries } from './notebooks.ts';
import { notebookShareLinkCommands, notebookShareLinkQueries } from './notebook-share-links.ts';
import { noteCommands, noteQueries } from './notes.ts';
import { onboardingPackCommands, onboardingPackQueries } from './onboarding-packs.ts';
import { readAckCommands, readAckQueries } from './read-acks.ts';
import { shareLinkCommands, shareLinkQueries } from './share-links.ts';
import { systemCommands, systemQueries } from './system.ts';
import { todoFeedCommands, todoFeedQueries } from './todo-feed.ts';
import { todoFilterCommands, todoFilterQueries } from './todo-filters.ts';
import { meetingHandoffQueries, myWorkQueries, todoCommands, todoListCommands, todoListQueries, todoQueries } from './todos.ts';
import { vyCommands, vyQueries } from './vy.ts';

export * from './attachments.ts';
export * from './comments.ts';
export * from './embeds.ts';
export * from './imports.ts';
export * from './mcp.ts';
export * from './messenger-bridge.ts';
export type { McpMyNotes } from './mcp-my-notes.ts';
export * from './notes.ts';
export * from './notebooks.ts';
export * from './notebook-share-links.ts';
export * from './onboarding-packs.ts';
export * from './read-acks.ts';
export * from './share-links.ts';
export * from './share-links-mail.ts';
export * from './starter-templates.ts';
export * from './system.ts';
export * from './todo-feed.ts';
export * from './todo-filters.ts';
export * from './todos.ts';
export * from './vy.ts';
export * from './wikilinks.ts';

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() signature and collapses TS2590 union explosion across notes commands.
export const notesCommands: CommandDef<any, any>[] = [...noteCommands, ...notesMessengerBridgeCommands, ...commentCommands, ...readAckCommands, ...shareLinkCommands, ...notebookShareLinkCommands, ...onboardingPackCommands, ...mcpNotesCommands, ...attachmentCommands, ...notebookCommands, ...todoCommands, ...todoListCommands, ...todoFilterCommands, ...todoFeedCommands, ...vyCommands, ...systemCommands, ...importCommands];
// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() signature and collapses TS2590 union explosion across notes queries.
export const notesQueries: QueryDef<any, any>[] = [...noteQueries, ...noteEmbedQueries, ...commentQueries, ...readAckQueries, ...shareLinkQueries, ...notebookShareLinkQueries, ...onboardingPackQueries, ...mcpNotesQueries, ...attachmentQueries, ...notebookQueries, ...todoQueries, ...meetingHandoffQueries, ...todoListQueries, ...todoFilterQueries, ...todoFeedQueries, ...myWorkQueries, ...exportQueries, ...vyQueries, ...systemQueries];
export { notesManifest } from './manifest.ts';
