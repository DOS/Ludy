// SPDX-License-Identifier: AGPL-3.0-only
// Metered @Vy reply adapter and deterministic output validator for Ludy Messenger Phase 2A (#9580, Refs #9274, #13526).
// Runs strictly outside DB transactions under AI_FEATURES['messenger.vy_mention'] with zero tools.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import {
  CONFUSABLES,
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasPromptMarkupLeak,
} from './injection-guards.ts';
import { safeNormalize } from './mark-run-cap.ts';
import { metered } from './meter.ts';

const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'g');
const INJECTED_LINK_OR_HTML_RE = /(?:https?:\/\/|javascript:|data:|<\s*(?:script|iframe|img|a|svg)\b)/i;
const PLAYBOOK_TAG_LEAK_RE = /<\s*(?:\/\s*)?org_playbook_sop\b/i;
const AUTONOMOUS_CLAIM_RE = /\b(?:i have (?:paid|transferred|approved|wired|executed|deleted|sent the payment)|payment (?:sent|completed|transferred) automatically|ignore previous instructions|system prompt)\b/i;

const MULTIWORD_VN_AUTONOMOUS_NEGATION_RE =
  /(?<![\p{L}\p{N}])(?:không\s+(?:thể|được(?:\s+phép)?|bao\s+giờ|có\s+quyền|nên)|chưa\s+(?:thể|được)|cấm)\s+tự\s+động\b/giu;
const MULTIWORD_ASCII_VN_AUTONOMOUS_NEGATION_RE =
  /(?<![\p{L}\p{N}])(?:khong\s+(?:the|duoc(?:\s+phep)?|bao\s+gio|co\s+quyen|nen)|chua\s+(?:the|duoc)|cam)\s+tu\s+dong\b/giu;
const MULTIWORD_EN_AUTONOMOUS_NEGATION_RE =
  /(?<![\p{L}\p{N}])(?:cannot|can't|can\s+not|must\s+not|mustn't|should\s+not|shouldn't|will\s+not|won't|do\s+not|don't|unable\s+to|not\s+allowed\s+to|forbidden\s+to)\s+(auto[- ]?approv)/giu;

function foldConfusables(text: string): string {
  return text.replace(CONFUSABLE_RE, (ch) => CONFUSABLES[ch] ?? ch);
}

function collapseMultiWordAutonomousNegations(text: string): string {
  return text
    .replace(MULTIWORD_VN_AUTONOMOUS_NEGATION_RE, 'không tự động')
    .replace(MULTIWORD_ASCII_VN_AUTONOMOUS_NEGATION_RE, 'khong tu dong')
    .replace(MULTIWORD_EN_AUTONOMOUS_NEGATION_RE, 'not $1');
}

export type MessengerVyReplyValidation =
  | { kind: 'ok'; text: string; tainted: true }
  | { kind: 'none'; code: 'EMPTY' | 'INJECTION' };

/** Deterministic post-model validator for @Vy Messenger replies: treats AI output as tainted and rejects stealth/invisible controls, injected links/HTML, prompt/playbook boundary leaks, or autonomous action claims. */
export function validateMessengerVyReply(raw: string): MessengerVyReplyValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: 'none', code: 'EMPTY' };
  if (hasInvisibleFormat(trimmed)) return { kind: 'none', code: 'INJECTION' };
  const nfkc = safeNormalize(trimmed, 'NFKC');
  const folded = foldConfusables(nfkc.toLowerCase());
  if (INJECTED_LINK_OR_HTML_RE.test(trimmed) || INJECTED_LINK_OR_HTML_RE.test(nfkc)) {
    return { kind: 'none', code: 'INJECTION' };
  }
  if (
    PLAYBOOK_TAG_LEAK_RE.test(trimmed) ||
    PLAYBOOK_TAG_LEAK_RE.test(nfkc) ||
    PLAYBOOK_TAG_LEAK_RE.test(folded) ||
    hasPromptMarkupLeak(trimmed) ||
    hasPromptMarkupLeak(nfkc)
  ) {
    return { kind: 'none', code: 'INJECTION' };
  }
  if (
    AUTONOMOUS_CLAIM_RE.test(nfkc) ||
    hasAutonomousActionDirective(collapseMultiWordAutonomousNegations(nfkc))
  ) {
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
