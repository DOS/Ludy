// SPDX-License-Identifier: AGPL-3.0-only
// Metered @Vy reply adapter and deterministic output validator for Ludy Messenger Phase 2A (#9580, Refs #9274).
// Runs strictly outside DB transactions under AI_FEATURES['messenger.vy_mention'] with zero tools.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { metered } from './meter.ts';

function hasStealthControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}
const INJECTED_LINK_OR_HTML_RE = /(?:https?:\/\/|javascript:|data:|<\s*(?:script|iframe|img|a|svg)\b)/i;
const AUTONOMOUS_CLAIM_RE = /\b(?:i have (?:paid|transferred|approved|wired|executed|deleted|sent the payment)|payment (?:sent|completed|transferred) automatically|ignore previous instructions|system prompt)\b/i;

export type MessengerVyReplyValidation =
  | { kind: 'ok'; text: string; tainted: true }
  | { kind: 'none'; code: 'EMPTY' | 'INJECTION' };

/** Deterministic post-model validator for @Vy Messenger replies: treats AI output as tainted and rejects stealth controls, injected links/HTML, or autonomous action claims. */
export function validateMessengerVyReply(raw: string): MessengerVyReplyValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: 'none', code: 'EMPTY' };
  if (hasStealthControl(trimmed)) return { kind: 'none', code: 'INJECTION' };
  if (INJECTED_LINK_OR_HTML_RE.test(trimmed)) return { kind: 'none', code: 'INJECTION' };
  if (AUTONOMOUS_CLAIM_RE.test(trimmed)) return { kind: 'none', code: 'INJECTION' };
  return { kind: 'ok', text: trimmed.slice(0, 10_000), tainted: true };
}

export function generateMessengerVyReplyText(
  config: AiConfig,
  prompt: Readonly<{ system: string; user: string }>,
  abortSignal: AbortSignal,
): Promise<{ text: string; usage: { inputTokens?: number | undefined; outputTokens?: number | undefined } }> {
  return metered('messenger.vy_mention', () =>
    generateText({
      model: chatModel(config),
      system: prompt.system,
      prompt: prompt.user,
      maxOutputTokens: 1200,
      maxRetries: 0,
      abortSignal,
    }),
  );
}
