// SPDX-License-Identifier: AGPL-3.0-only
// @Vy mention detection helper for Ludy Messenger (#9580, Refs #9274).
// Strictly enforces DESIGN.md 1.1: Vy (gm) is the ONLY conversational AI assistant.
// Operational coworkers (Ly, Uy, Dy, My, Ty) never get separate chat personas or @-mention chatbots.

const VY_MENTION_RE = /(?:^|[\s(,:;])@vy(?=$|[\s),.:;!?])/i;

/** Returns true when the message body explicitly mentions @Vy (case-insensitive word boundary). */
export function detectVyMention(body: string): boolean {
  return VY_MENTION_RE.test(body);
}

/** Strips the leading @Vy mention token to form a clean prompt for Vy. */
export function extractVyPrompt(body: string): string {
  const cleaned = body.replace(/(?:^|[\s(,:;])@vy(?=$|[\s),.:;!?])/gi, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : body.trim();
}
