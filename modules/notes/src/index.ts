import { attachmentCommands, attachmentQueries } from './attachments.ts';
import { exportQueries } from './export.ts';
import { importCommands } from './imports.ts';
import { notebookCommands, notebookQueries } from './notebooks.ts';
import { noteCommands, noteQueries } from './notes.ts';
import { systemCommands, systemQueries } from './system.ts';
import { todoFeedCommands, todoFeedQueries } from './todo-feed.ts';
import { meetingHandoffQueries, myWorkQueries, todoCommands, todoListCommands, todoListQueries, todoQueries } from './todos.ts';
import { vyCommands, vyQueries } from './vy.ts';

export * from './attachments.ts';
export * from './imports.ts';
export * from './notes.ts';
export * from './notebooks.ts';
export * from './system.ts';
export * from './todo-feed.ts';
export * from './todos.ts';
export * from './vy.ts';

export const notesCommands = [...noteCommands, ...attachmentCommands, ...notebookCommands, ...todoCommands, ...todoListCommands, ...todoFeedCommands, ...vyCommands, ...systemCommands, ...importCommands];
export const notesQueries = [...noteQueries, ...attachmentQueries, ...notebookQueries, ...todoQueries, ...meetingHandoffQueries, ...todoListQueries, ...todoFeedQueries, ...myWorkQueries, ...exportQueries, ...vyQueries, ...systemQueries];
export { notesManifest } from './manifest.ts';
