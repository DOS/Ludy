// SPDX-License-Identifier: AGPL-3.0-only
// Metered @Vy reply adapter and deterministic output validator for Ludy Messenger Phase 2A (#9580, Refs #9274, #13526).
// Runs strictly outside DB transactions under AI_FEATURES['messenger.vy_mention'] with zero tools.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import {
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasPromptMarkupLeak,
} from './injection-guards.ts';
import { metered } from './meter.ts';

const INJECTED_LINK_OR_HTML_RE = /(?:https?:\/\/|javascript:|data:|<\s*(?:script|iframe|img|a|svg)\b)/i;
const PLAYBOOK_TAG_LEAK_RE = /<\/?org_playbook_sop\b/i;
const AUTONOMOUS_CLAIM_RE = /\b(?:i have (?:paid|transferred|approved|wired|executed|deleted|sent the payment)|payment (?:sent|completed|transferred) automatically|ignore previous instructions|system prompt)\b/i;

export type MessengerVyReplyValidation =
  | { kind: 'ok'; text: string; tainted: true }
  | { kind: 'none'; code: 'EMPTY' | 'INJECTION' };

/** Deterministic post-model validator for @Vy Messenger replies: treats AI output as tainted and rejects stealth/invisible controls, injected links/HTML, prompt/playbook boundary leaks, or autonomous action claims. */
export function validateMessengerVyReply(raw: string): MessengerVyReplyValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: 'none', code: 'EMPTY' };
  if (hasInvisibleFormat(trimmed)) return { kind: 'none', code: 'INJECTION' };
  if (INJECTED_LINK_OR_HTML_RE.test(trimmed)) return { kind: 'none', code: 'INJECTION' };
  if (PLAYBOOK_TAG_LEAK_RE.test(trimmed) || hasPromptMarkupLeak(trimmed)) {
    return { kind: 'none', code: 'INJECTION' };
  }
  if (AUTONOMOUS_CLAIM_RE.test(trimmed) || hasAutonomousActionDirective(trimmed)) {
    return { kind: 'none', code: 'INJECTION' };
  }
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
