// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Messenger Phase 2A module entry point (#9580, Refs #9274).
import { channelCommands, channelQueries } from './channels.ts';
import { messageCommands, messageQueries } from './messages.ts';

export { messengerManifest } from './manifest.ts';
export { detectVyMention, extractVyPrompt } from './vy-mention.ts';
export const messengerCommands = [...channelCommands, ...messageCommands];
export const messengerQueries = [...channelQueries, ...messageQueries];
