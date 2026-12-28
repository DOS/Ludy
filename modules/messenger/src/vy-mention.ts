// SPDX-License-Identifier: AGPL-3.0-only
// Strict @Vy mention detection for Ludy Messenger Phase 2A (#9580, Refs #9274; updated #13387).
// Keeps detectVyMention and extractVyPrompt 100% backwards-compatible for Vy-only callers while delegating
// to the unified coworker-mention parser (ignoring emails, code blocks, substrings, and other coworkers).
import { detectCoworkerMentions, extractCoworkerPrompt } from './coworker-mention.ts';

/** Returns true if body contains an explicit @Vy mention outside code blocks and emails. */
export function detectVyMention(body: string): boolean {
  return detectCoworkerMentions(body, undefined, ['gm']).includes('gm');
}

/** Strips @Vy mention tokens from the message body so the remaining prompt is clean. */
export function extractVyPrompt(body: string): string {
  return extractCoworkerPrompt(body, 'gm');
}
