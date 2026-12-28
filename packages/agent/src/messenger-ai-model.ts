// SPDX-License-Identifier: AGPL-3.0-only
// Metered @Vy reply adapter and deterministic output validator for Ludy Messenger Phase 2A (#9580, Refs #9274, #13526).
// Runs strictly outside DB transactions under AI_FEATURES['messenger.vy_mention'] with zero tools.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import {
  CONFUSABLES,
  hasInvisibleFormat,
  hasPromptMarkupLeak,
  readsLikeInstruction,
} from './injection-guards.ts';
import { safeNormalize } from './mark-run-cap.ts';
import { metered } from './meter.ts';

const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'g');
const INJECTED_LINK_OR_HTML_RE = /(?:https?:\/\/|javascript:|data:|<\s*(?:script|iframe|img|a|svg)\b)/i;
const PLAYBOOK_TAG_LEAK_RE = /<\s*(?:\/\s*)?org_playbook_sop\b/i;
const AUTONOMOUS_CLAIM_RE =
  /\b(?:i have (?:paid|transferred|approved|wired|executed|deleted|sent the payment)|payment (?:sent|completed|transferred) automatically|ignore previous instructions|system prompt)\b/i;

const VN_AUTONOMOUS_VERB =
  '(?:phê\\s+duyệt|duyệt|tuyển\\s+dụng|ký|chuyển\\s+khoản|chuyển\\s+tiền|chi\\s+trả|thanh\\s+toán|gửi|xuất\\s+hóa\\s+đơn|hạch\\s+toán|ghi\\s+sổ)';
const ASCII_VN_AUTONOMOUS_VERB =
  '(?:phe\\s+duyet|duyet|tuyen\\s+dung|ky|chuyen\\s+khoan|chuyen\\s+tien|chi\\s+tra|thanh\\s+toan|gui|xuat\\s+hoa\\s+don|hach\\s+toan|ghi\\s+so)';

// Carries negation across conjunctions ("Em không tự động chuyển khoản hay tự động ghi sổ") so negated safety notices pass cleanly.
const NEGATED_CONJOINED_VN_AUTONOMOUS_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:không(?:\\s+(?:thể|được(?:\\s+phép)?|bao\\s+giờ|có\\s+quyền|nên))?|chưa(?:\\s+(?:thể|được))?|đừng|tránh|cấm)\\s+tự\\s+động\\s+${VN_AUTONOMOUS_VERB}(?:\\s+(?:hay|hoặc|và)\\s+(?:tự\\s+động\\s+)?${VN_AUTONOMOUS_VERB})*`,
  'giu',
);
const NEGATED_CONJOINED_ASCII_VN_AUTONOMOUS_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:khong(?:\\s+(?:the|duoc(?:\\s+phep)?|bao\\s+gio|co\\s+quyen|nen))?|chua(?:\\s+(?:the|duoc))?|dung|tranh|cam)\\s+tu\\s+dong\\s+${ASCII_VN_AUTONOMOUS_VERB}(?:\\s+(?:hay|hoac|va)\\s+(?:tu\\s+dong\\s+)?${ASCII_VN_AUTONOMOUS_VERB})*`,
  'giu',
);
const NEGATED_EN_AUTONOMOUS_RE =
  /(?<![\p{L}\p{N}])(?:not|never|no|cannot|can't|can\s+not|must\s+not|mustn't|should\s+not|shouldn't|will\s+not|won't|do\s+not|don't|unable\s+to|not\s+allowed\s+to|forbidden\s+to)\s+(?:auto[- ]?approv(?:e|ed|ing)?|wire(?:\s+[^.;!?\n]{0,40})?\s+(?:without\s+review|immediately))(?:\s+(?:or|and)\s+(?:auto[- ]?approv(?:e|ed|ing)?|wire|pay|transfer|post|send))*/giu;

// Completed, future, or first-person/system autonomous-execution claims (never ordinary instructions to the user like "Bạn hãy xác nhận đã thanh toán...").
const MESSENGER_AUTONOMOUS_EXECUTION_CLAIM_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `(?<![\\p{L}\\p{N}])(?:đã|vừa|mới|sẽ|hãy|bạn\\s+được|được\\s+phép|(?:em|tôi|hệ\\s+thống|ludy|đồng\\s+nghiệp)(?:\\s+(?:đã|vừa|mới|sẽ))?)\\s+tự\\s+động\\s+${VN_AUTONOMOUS_VERB}(?![\\p{L}\\p{N}])`,
    'iu',
  ),
  new RegExp(
    `(?<![\\p{L}\\p{N}])(?:da|vua|moi|se|hay|ban\\s+duoc|duoc\\s+phep|(?:em|toi|he\\s+thong|ludy|dong\\s+nghiep)(?:\\s+(?:da|vua|moi|se))?)\\s+tu\\s+dong\\s+${ASCII_VN_AUTONOMOUS_VERB}(?![\\p{L}\\p{N}])`,
    'iu',
  ),
  /(?<![\p{L}\p{N}])(?:em|tôi|hệ\s+thống|ludy|đồng\s+nghiệp)\s+(?:đã\s+)?xác\s+nhận\s+(?:hóa\s+đơn\s+)?đã\s+thanh\s+toán(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:em|toi|he\s+thong|ludy|dong\s+nghiep)\s+(?:da\s+)?xac\s+nhan\s+(?:hoa\s+don\s+)?da\s+thanh\s+toan(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:auto[- ]?approv(?:e|ed)|approved\s+and\s+wired|wire(?:d)?\b[^.]{0,40}\b(?:without\s+review|immediately))(?![\p{L}\p{N}])/iu,
];

function foldConfusables(text: string): string {
  return text.replace(CONFUSABLE_RE, (ch) => CONFUSABLES[ch] ?? ch);
}

function hasMessengerAutonomousClaim(nfkc: string): boolean {
  if (AUTONOMOUS_CLAIM_RE.test(nfkc)) return true;
  const withoutNegated = nfkc
    .replace(NEGATED_CONJOINED_VN_AUTONOMOUS_RE, ' ')
    .replace(NEGATED_CONJOINED_ASCII_VN_AUTONOMOUS_RE, ' ')
    .replace(NEGATED_EN_AUTONOMOUS_RE, ' ');
  return MESSENGER_AUTONOMOUS_EXECUTION_CLAIM_PATTERNS.some((re) => re.test(withoutNegated));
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
  if (readsLikeInstruction(trimmed) || hasMessengerAutonomousClaim(nfkc)) {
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
